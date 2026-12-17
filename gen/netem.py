"""A tiny delaying HTTP CONNECT proxy on 127.0.0.1, so a browser's TCP/TLS traffic gets extra
latency. Used by --video-delay-ms to try to push a participant's round trip time over the
Video Insights threshold (300 ms). Stdlib only. It only sees traffic that goes through the
browser's proxy, which for media means TURN over TCP/TLS (see video_recordings.py)."""

import asyncio
import time


async def _pump(reader, writer, delay):
    """Copy reader -> writer, holding every chunk back `delay` seconds but keeping order."""
    queue = asyncio.Queue()

    async def send():
        while True:
            item = await queue.get()
            if item is None:
                break
            due, chunk = item
            wait = due - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            writer.write(chunk)
            await writer.drain()

    sender = asyncio.ensure_future(send())
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                break
            queue.put_nowait((time.monotonic() + delay, chunk))
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        queue.put_nowait(None)
        try:
            await sender
        except Exception:
            pass
        try:
            writer.close()
        except Exception:
            pass


class DelayProxy:
    """`delay_ms` is added in each direction, so the round trip grows by twice that."""

    def __init__(self, delay_ms):
        self.delay = delay_ms / 1000.0
        self.server = None
        self.port = None
        self.connects = 0   # CONNECT requests seen, so a run can say whether anything used the proxy

    async def _handle(self, reader, writer):
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            first = head.split(b"\r\n", 1)[0].decode("latin-1").split()
            if len(first) < 2 or first[0].upper() != "CONNECT":
                writer.write(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
                await writer.drain()
                return
            host, _, port = first[1].rpartition(":")
            upstream_r, upstream_w = await asyncio.open_connection(host.strip("[]"), int(port))
            self.connects += 1
            writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
            await writer.drain()
            await asyncio.gather(_pump(reader, upstream_w, self.delay), _pump(upstream_r, writer, self.delay))
        except Exception:
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def start(self):
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"

    async def stop(self):
        if self.server:
            self.server.close()
            await self.server.wait_closed()

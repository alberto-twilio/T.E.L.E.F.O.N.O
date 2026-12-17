"""
Video rooms WITH participants, so Twilio produces real recordings.

Why this is not in gen/core.py: a recording only exists when a participant
publishes audio/video, which needs a real WebRTC client. This module drives
headless Chromium (Playwright, fake camera/mic) with twilio-video.js. It is
the only place in the repo that needs a third-party package, so it is never
imported by gen/core.py and never ends up in a standalone script.

Flow: (temporary) API key -> per room: create it with
RecordParticipantsOnConnect -> participants join concurrently, hold, leave ->
complete the room -> wait for its recordings to reach `completed`.

Progress lines parsed by desktop/lib/progress.js (keep the format):
  [plan] video_recordings=N        N = participants
  [video_rec i/n] room=... identity=... hold=Ns joined=... err=... ua=... sdk=... region=... end=<mode>/<observed> behavior=<name> delay=<ms>
  [plan] video_compositions=N      N = rooms with completed recordings (--video-compose)
  [video_comp i/n] room=... composition=... status=... err=...
"""
import os
import json
import time
import hmac
import glob
import random
import base64
import hashlib
import asyncio
import urllib.error
import urllib.parse
import urllib.request
import signal
import sys

from . import core
from . import netem

# twilio-video.js versions the participants load (each checked to exist on unpkg).
# --video-insights picks one per participant so the Insights "SDK" segment has variety.
SDK_VERSIONS = ["2.36.1", "2.33.0", "2.31.0", "2.28.2", "2.27.0"]
DEFAULT_SDK_VERSION = SDK_VERSIONS[0]

# User agents for --video-insights. Insights parses the user agent for OS / browser /
# device, so these only vary what it reports; the engine is still headless Chromium
# (and the SDK still identifies as twilio-video.js). Chromium-family only on purpose:
# a Safari or Firefox user agent on a Chromium engine is not verified to connect.
UA_PROFILES = {
    "windows-chrome": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "mac-chrome": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "linux-chrome": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "windows-edge": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
    "android-chrome": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
}

# Same values twilio-video.js accepts for `region` (signaling) and Rooms accept for
# MediaRegion. Not every tier has all of them; a region the tier lacks just fails
# that participant/room with Twilio's own error, nothing is guessed.
SIGNALING_REGIONS = ["gll", "us1", "us2", "au1", "br1", "de1", "ie1", "in1", "jp1", "sg1"]
MEDIA_REGIONS = [r for r in SIGNALING_REGIONS if r != "gll"]

# How a participant leaves under --video-insights: the SDK disconnects ("client"), the
# server removes them through REST ("kick"), or they vanish without a goodbye ("drop": the
# network goes offline before the page closes). On stage client and kick both showed up as
# end reason disconnected_via_api, so kick adds nothing to that segment; drop is there to
# find out what else Insights reports. A token expiring mid-call was tried and does NOT
# disconnect the participant, so it is not a mode. --video-end-modes restricts the mix.
END_MODES = ["client", "kick", "drop"]
END_MODE_WEIGHTS = {"client": 4, "kick": 1, "drop": 3}
# What a participant does while connected under --video-insights (one per participant):
# "steady" publishes camera + mic and does nothing; "toggle" mutes the mic and turns the
# camera off and on a few times (track enabled/disabled events); "audio-only" joins with no
# video track; "screenshare" also publishes a second, canvas-drawn video track named
# "screen"; "simulcast" asks for VP8 simulcast and a collaboration bandwidth profile.
# Not verified yet against the Console, see docs/USAGE.md.
BEHAVIORS = ["steady", "toggle", "audio-only", "screenshare", "simulcast"]
BEHAVIOR_WEIGHTS = {"steady": 3, "toggle": 3, "audio-only": 1, "screenshare": 2, "simulcast": 2}
DROP_SETTLE_SECONDS = 40        # after a drop, wait for the server to notice before the room is completed
STAGGER_MAX_SECONDS = 8.0       # joins are spread over this window so concurrency differs per room
REJOIN_GAP_SECONDS = (2, 5)     # pause between a participant leaving and rejoining with the same identity
KICK_TIMEOUT_EXTRA = 60         # how long the browser waits for a server-side end before giving up
INSIGHTS_HOLD = "30s-2m"        # long enough for several 10 second quality intervals
PAGE_ORIGIN = "https://telefono.local"
RECORDING_WAIT_SECONDS = 90
COMPOSITION_WAIT_SECONDS = 300

# Stage/dev hosts resolve to private addresses (VPN); Chrome would otherwise block
# a "public" page from opening the signaling websocket to them.
CHROME_ARGS = [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,"
    "PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests",
]

# Resolves {sid, remote}: remote is true when the room ended the connection (REST kick,
# expired token) before the hold time ran out, false when this client hung up.
JOIN_JS = """async ([token, name, holdMs, env, region, drop, behavior, relay]) => {
  const tracks = await Twilio.Video.createLocalTracks(
    behavior === 'audio-only' ? {audio: true} : {audio: true, video: {width: 320, height: 240}});
  const opts = {name, tracks, environment: env};
  if (region) opts.region = region;
  if (relay) opts.iceTransportPolicy = 'relay';   // media must go through a TURN relay (TCP/TLS via the delaying proxy)
  if (behavior === 'simulcast') {
    opts.preferredVideoCodecs = [{codec: 'vp8', simulcast: true}];
    opts.bandwidthProfile = {video: {mode: 'collaboration', dominantSpeakerPriority: 'high'}};
  }
  const room = await Twilio.Video.connect(token, opts);
  const sid = room.localParticipant.sid;
  const extra = [];
  const timers = [];
  if (behavior === 'screenshare') {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const g = canvas.getContext('2d');
    let n = 0;
    timers.push(setInterval(() => {
      g.fillStyle = 'hsl(' + ((n * 7) % 360) + ',60%,40%)'; g.fillRect(0, 0, 640, 360);
      g.fillStyle = '#fff'; g.font = '32px sans-serif'; g.fillText('screen ' + (n++), 40, 190);
    }, 200));
    const screen = new Twilio.Video.LocalVideoTrack(canvas.captureStream(5).getVideoTracks()[0], {name: 'screen'});
    await room.localParticipant.publishTrack(screen);
    extra.push(screen);
  }
  if (behavior === 'toggle') {
    let on = false;
    timers.push(setInterval(() => {
      on = !on;
      tracks.forEach(t => on ? t.disable() : t.enable());
    }, Math.max(4000, Math.floor(holdMs / 6))));
  }
  const remote = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), holdMs);
    room.once('disconnected', () => { clearTimeout(timer); resolve(true); });
  });
  if (!drop) room.disconnect();   // a drop leaves without telling the server; Python takes the network offline next
  timers.forEach(clearInterval);
  tracks.concat(extra).forEach(t => t.stop && t.stop());
  return {sid, remote};
}"""


def _b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def make_token(account_sid, key_sid, secret, identity, room_name, ttl=900):
    header = _b64(json.dumps({"alg": "HS256", "typ": "JWT", "cty": "twilio-fpa;v=1"}).encode())
    now = int(time.time())
    payload = _b64(json.dumps({
        "jti": f"{key_sid}-{now}", "iss": key_sid, "sub": account_sid, "iat": now, "exp": now + ttl,
        "grants": {"identity": identity, "video": {"room": room_name}},
    }).encode())
    sig = _b64(hmac.new(secret.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def _api(host, auth, method, path, data=None):
    req = urllib.request.Request(f"https://{host}{path}", method=method,
                                 data=urllib.parse.urlencode(data).encode() if data else None)
    req.add_header("Authorization", auth)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = r.read()
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        return {"error": True, "status": e.code, "body": e.read().decode()[:300]}
    except Exception as e:
        return {"error": True, "status": None, "body": str(e)}


def video_environment(api_host):
    """api.stage.twilio.com -> 'stage', api.dev.twilio.com -> 'dev'."""
    parts = api_host.split(".")
    return parts[1] if len(parts) == 4 and parts[1] in ("stage", "dev") else "prod"


def sdk_url(version):
    return f"https://unpkg.com/twilio-video@{version}/dist/twilio-video.min.js"


def split_regions(value):
    """'us1, au1' -> ['us1', 'au1']; None/'' -> []."""
    return [r.strip() for r in (value or "").split(",") if r.strip()] if isinstance(value, str) else list(value or [])


def region_errors(tier, tier_regions, signaling, media):
    """Signaling / media regions the environment does not have, as messages (empty = fine). A region the
    tier lacks does not fail cleanly later: on stage every participant given sg1 or in1 got a generic
    "Signaling connection error". `gll` (the SDK's global low latency routing) is always allowed for signaling."""
    errors = []
    for label, wanted, allowed in (("signaling", signaling, list(tier_regions) + ["gll"]), ("media", media, list(tier_regions))):
        bad = [r for r in wanted if r not in allowed]
        if bad:
            errors.append(f"Video {label} region {', '.join(bad)} is not available on {tier}. Available: {', '.join(allowed)}.")
    return errors


def plan_participants(count, insights=False, signaling_regions=None, rng=random, end_modes=None, delay_share=0):
    """What each participant of one room is: identity, user agent, SDK version, signaling
    region, how it ends, when it joins. Pure (no I/O) so it can be tested. Without
    `insights` everyone is the same default client that joins at once and hangs up.

    With `insights`, the last of 3+ participants is the same user as the one before
    (same identity and client) joining after that one left: Twilio sees two Participant
    SIDs for one identity. It counts as a participant, so it counts against the prod cap.
    `after` is the index of the slot that must finish first. `end_modes` limits which
    ways of leaving are drawn (default: all of END_MODES)."""
    modes = [m for m in END_MODES if m in end_modes] if end_modes else list(END_MODES)
    slots = []
    for i in range(count):
        slot = {"identity": f"p{i + 1}", "ua": None, "sdk": DEFAULT_SDK_VERSION,
                "signaling_region": rng.choice(signaling_regions) if signaling_regions else None,
                "end_mode": "client", "delay": 0.0, "after": None, "behavior": "steady",
                "degrade": delay_share > 0 and rng.random() * 100 < delay_share}
        if insights:
            slot["behavior"] = rng.choices(BEHAVIORS, weights=[BEHAVIOR_WEIGHTS[b] for b in BEHAVIORS])[0]
            slot["ua"] = rng.choice(list(UA_PROFILES))
            slot["sdk"] = rng.choice(SDK_VERSIONS)
            slot["end_mode"] = rng.choices(modes, weights=[END_MODE_WEIGHTS[m] for m in modes])[0]
            slot["delay"] = 0.0 if i == 0 else round(rng.uniform(0, STAGGER_MAX_SECONDS), 1)
        slots.append(slot)
    if insights and count >= 3:
        first, last = slots[count - 2], slots[count - 1]
        first["end_mode"] = "client"
        last.update(identity=first["identity"], ua=first["ua"], sdk=first["sdk"],
                    signaling_region=first["signaling_region"], end_mode="client", delay=0.0, after=count - 2,
                    behavior=first["behavior"], degrade=first["degrade"])
    return slots


def rooms_for(participants, n_rooms, insights=False):
    """--video-insights wants at least 2 participants per room (a lone participant
    receives nothing, so the Receive graph stays empty). It lowers the number of rooms
    instead of raising the participants, which keeps the prod cap on participants intact."""
    n_rooms = max(1, n_rooms)
    return max(1, min(n_rooms, participants // 2)) if insights else n_rooms


def distribute(participants, rooms):
    """Participants per room, as even as possible (every room gets at least 1)."""
    base, extra = divmod(participants, rooms)
    return [base + (1 if i < extra else 0) for i in range(rooms)]


def _find_cached_chromium():
    """Playwright's own browser may not match this Playwright version; fall back to any
    Chromium already in its cache so no download is needed."""
    pattern = os.path.expanduser(
        "~/Library/Caches/ms-playwright/chromium-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing")
    found = sorted(glob.glob(pattern))
    return found[-1] if found else None


# With --video-delay-ms every participant goes through its own proxy (delay 0 for the healthy ones)
# and WebRTC may only use that proxy (no direct UDP), so media is TURN over TCP/TLS for everyone.
# Only a share of the participants (--video-delay-share, default 25%) gets a delay above 0.
DEFAULT_DELAY_SHARE = 25
DELAY_CHROME_ARGS = ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]


async def _launch(pw, extra_args=(), per_context_proxy=False):
    args = CHROME_ARGS + list(extra_args)
    extra = {"proxy": {"server": "per-context"}} if per_context_proxy else {}
    try:
        return await pw.chromium.launch(headless=True, args=args, **extra)
    except Exception as first:
        cached = _find_cached_chromium()
        if cached:
            return await pw.chromium.launch(executable_path=cached, headless=True, args=args, **extra)
        raise RuntimeError(f"Chromium is not available ({str(first).splitlines()[0]}). "
                           "Run: python3 -m playwright install chromium")


async def _participant(ctx, tok, room_name, hold_ms, env, region=None, sdk=DEFAULT_SDK_VERSION, drop=False,
                       behavior="steady", relay=False):
    page = await ctx.new_page()
    try:
        await page.route(f"{PAGE_ORIGIN}/**", lambda route: route.fulfill(
            body=f'<html><body><script src="{sdk_url(sdk)}"></script></body></html>', content_type="text/html"))
        await page.goto(f"{PAGE_ORIGIN}/")
        await page.wait_for_function("window.Twilio && window.Twilio.Video", timeout=30000)
        res = await page.evaluate(JOIN_JS, [tok, room_name, hold_ms, env, region, drop, behavior, relay])
        if drop:
            await ctx.set_offline(True)  # closing the page now cannot send the SDK's goodbye
        return res
    finally:
        await page.close()


def _kick_after(delay, video_host, auth, room_sid, identity):
    time.sleep(delay)
    return _kick(video_host, auth, room_sid, identity)


def _kick(video_host, auth, room_sid, identity):
    """Server-side end of one participant (REST). Returns an error string or None. The
    participant may still be connecting, so it looks for them for a few seconds."""
    for _ in range(6):
        found = core.video_request(video_host, auth, "GET",
                                   f"/Rooms/{room_sid}/Participants?Status=connected&Identity={urllib.parse.quote(identity)}")
        people = found.get("participants", []) if not found.get("error") else []
        if people:
            res = core.video_request(video_host, auth, "POST", f"/Rooms/{room_sid}/Participants/{people[0]['sid']}",
                                     {"Status": "disconnected"})
            return res.get("body") if res.get("error") else None
        time.sleep(2)
    return "participant not found to disconnect"


def _wait_for_recordings(video_host, auth, room_sid):
    deadline = time.time() + RECORDING_WAIT_SECONDS
    recs = []
    while time.time() < deadline:
        r = core.video_request(video_host, auth, "GET", f"/Rooms/{room_sid}/Recordings")
        recs = r.get("recordings", []) if not r.get("error") else []
        if recs and all(x.get("status") == "completed" for x in recs):
            break
        time.sleep(4)
    return [{"type": x.get("type"), "status": x.get("status")} for x in recs]


async def _run(cfg, plan, n_rooms, per_room, holds_spec):
    from playwright.async_api import async_playwright

    video_host, auth = cfg["video_host"], cfg["auth_header"]
    env = video_environment(cfg["host"])
    prefix = plan.get("video_room_prefix") or "telefono"
    stamp = format(int(time.time()), "x")
    insights = bool(plan.get("video_insights"))
    end_modes = split_regions(plan.get("video_end_modes"))
    delay_spec = str(plan.get("video_delay_ms") or "").strip()
    delay_share = int(plan.get("video_delay_share") if plan.get("video_delay_share") is not None else DEFAULT_DELAY_SHARE)
    delay_share = delay_share if delay_spec else 0
    sig_regions = split_regions(plan.get("video_signaling_regions"))
    media_regions = split_regions(plan.get("video_media_regions"))
    total = sum(per_room)
    entries, rooms_out = [], []
    counter = {"n": 0}

    def report(entry):
        counter["n"] += 1
        entry["index"] = counter["n"] - 1
        entries.append(entry)
        # the part up to err= is parsed by desktop/lib/progress.js (prefix only); the rest is for people
        print(f"[video_rec {counter['n']}/{total}] room={entry['room_name']} identity={entry['identity']} "
              f"hold={entry['hold_seconds']}s joined={entry['joined']} err={entry['error']} "
              f"ua={entry.get('ua')} sdk={entry.get('sdk')} region={entry.get('signaling_region')} "
              f"end={entry.get('end_mode')}/{entry.get('ended_by')} behavior={entry.get('behavior')} delay={entry.get('delay_ms')}", flush=True)

    proxies = []
    if delay_spec:
        print(f"[delay] {delay_share}% of participants get +{delay_spec}ms each way; "
              "all media is forced to a TURN relay through a local proxy", flush=True)

    async with async_playwright() as pw:
        try:
            browser = await _launch(pw, DELAY_CHROME_ARGS if delay_spec else (), bool(delay_spec))
        except Exception as e:
            for r, count in enumerate(per_room):
                for p in range(count):
                    report({"room_name": f"{prefix}-rec-{stamp}-{r + 1}", "room_sid": None,
                            "identity": f"p{p + 1}", "hold_seconds": 0, "joined": False, "error": str(e)})
            return entries, rooms_out
        try:
            for r, count in enumerate(per_room):
                name = f"{prefix}-rec-{stamp}-{r + 1}"
                media_region = media_regions[r % len(media_regions)] if media_regions else None
                params = {"UniqueName": name, "AudioOnly": "false", "RecordParticipantsOnConnect": "true"}
                if media_region:
                    params["MediaRegion"] = media_region
                room = core.video_request(video_host, auth, "POST", "/Rooms", params)
                room_sid = room.get("sid")
                if not room_sid:
                    for p in range(count):
                        report({"room_name": name, "room_sid": None, "identity": f"p{p + 1}", "hold_seconds": 0,
                                "joined": False, "error": f"room not created: {room.get('body')}"})
                    continue
                slots = plan_participants(count, insights, sig_regions, end_modes=end_modes, delay_share=delay_share)
                finished = [asyncio.Event() for _ in slots]
                loop = asyncio.get_event_loop()

                async def one(p, name=name, room_sid=room_sid, media_region=media_region, slots=slots, finished=finished):
                    slot = slots[p]
                    hold = core.parse_duration_range_spec(holds_spec) or 5
                    mode = slot["end_mode"]
                    entry = {"room_name": name, "room_sid": room_sid, "identity": slot["identity"],
                             "hold_seconds": hold, "joined": False, "error": None, "ua": slot["ua"],
                             "sdk": slot["sdk"], "signaling_region": slot["signaling_region"],
                             "media_region": media_region, "end_mode": mode, "behavior": slot["behavior"], "delay_ms": None, "ended_by": None}
                    kick = None
                    ctx = None
                    try:
                        if slot["after"] is not None:
                            await finished[slot["after"]].wait()
                            await asyncio.sleep(random.uniform(*REJOIN_GAP_SECONDS))
                        elif slot["delay"]:
                            await asyncio.sleep(slot["delay"])
                        tok = make_token(cfg["account_sid"], cfg["key_sid"], cfg["key_secret"], slot["identity"], name)
                        ctx_args = {"user_agent": UA_PROFILES[slot["ua"]]} if slot["ua"] else {}
                        proxy = None
                        if delay_spec:
                            # resolved here, per participant, so a saved spec re-rolls every run
                            entry["delay_ms"] = core.parse_count_spec(delay_spec) if slot["degrade"] else 0
                            proxy = await netem.DelayProxy(entry["delay_ms"]).start()
                            proxies.append(proxy)
                            ctx_args["proxy"] = {"server": proxy.url}
                        ctx = await browser.new_context(**ctx_args)
                        await ctx.grant_permissions(["camera", "microphone"], origin=PAGE_ORIGIN)
                        # a kick ends on the server side; the browser just waits longer than the hold for that
                        hold_ms = (hold + (KICK_TIMEOUT_EXTRA if mode == "kick" else 0)) * 1000
                        if mode == "kick":
                            kick = loop.run_in_executor(None, _kick_after, hold, video_host, auth, room_sid, slot["identity"])
                        res = await _participant(ctx, tok, name, hold_ms, env, slot["signaling_region"], slot["sdk"],
                                                 drop=mode == "drop", behavior=slot["behavior"], relay=bool(proxy))
                        entry["joined"] = True
                        entry["ended_by"] = "remote" if res.get("remote") else ("drop" if mode == "drop" else "client")
                        if kick is not None:
                            kick_err = await kick
                            kick = None
                            if kick_err:
                                entry["error"] = f"kick failed: {kick_err}"
                    except Exception as e:
                        entry["error"] = str(e).splitlines()[0][:300]
                    finally:
                        if kick is not None:
                            await kick
                        if ctx is not None:
                            await ctx.close()
                        finished[p].set()
                    report(entry)
                    if mode == "drop" and entry["joined"]:
                        # give the server time to notice before the room is completed, or the end reason is "room ended"
                        await asyncio.sleep(DROP_SETTLE_SECONDS)

                try:
                    await asyncio.gather(*[one(p) for p in range(count)])
                finally:
                    core.video_request(video_host, auth, "POST", f"/Rooms/{room_sid}", {"Status": "completed"})
                recs = await loop.run_in_executor(None, _wait_for_recordings, video_host, auth, room_sid)
                rooms_out.append({"room_name": name, "room_sid": room_sid, "participants": count, "recordings": recs,
                                  "media_region": media_region})
        finally:
            await browser.close()
            if proxies:
                print(f"[delay] {sum(x.connects for x in proxies)} connections went through {len(proxies)} proxies", flush=True)
                for x in proxies:
                    await x.stop()
    return entries, rooms_out


def compose_rooms(cfg, rooms):
    """One composition (grid, mp4, 640x480, every audio source) per room whose recordings completed.
    Rooms are submitted first, then polled together, so the waits overlap instead of adding up."""
    video_host, auth = cfg["video_host"], cfg["auth_header"]
    todo = [r for r in rooms if r["recordings"] and all(x["status"] == "completed" for x in r["recordings"])]
    print(f"[plan] video_compositions={len(todo)}", flush=True)  # parsed by desktop/lib/progress.js, keep the format
    out, pending = [], []
    for room in todo:
        comp = core.video_request(video_host, auth, "POST", "/Compositions", {
            "RoomSid": room["room_sid"], "AudioSources": "*", "VideoLayout": json.dumps({"grid": {"video_sources": ["*"]}}),
            "Resolution": "640x480", "Format": "mp4"})
        entry = {"room_name": room["room_name"], "room_sid": room["room_sid"], "composition_sid": comp.get("sid"),
                 "status": comp.get("status"), "error": None if comp.get("sid") else f"composition not created: {comp.get('body')}"}
        out.append(entry)
        (pending if comp.get("sid") else []).append(entry)

    done = 0

    def report(entry):
        nonlocal done
        done += 1
        print(f"[video_comp {done}/{len(todo)}] room={entry['room_name']} composition={entry['composition_sid']} "
              f"status={entry['status']} err={entry['error']}", flush=True)

    for entry in out:
        if entry["error"]:
            report(entry)
    deadline = time.time() + COMPOSITION_WAIT_SECONDS
    while pending and time.time() < deadline:
        time.sleep(5)
        for entry in list(pending):
            c = core.video_request(video_host, auth, "GET", f"/Compositions/{entry['composition_sid']}")
            if c.get("error"):
                continue
            entry["status"] = c.get("status")
            if entry["status"] in ("completed", "failed", "deleted"):
                if entry["status"] != "completed":
                    entry["error"] = f"composition {entry['status']}"
                pending.remove(entry)
                report(entry)
    for entry in pending:
        entry["error"] = f"composition still {entry['status']} after {COMPOSITION_WAIT_SECONDS}s"
        report(entry)
    return out


def _raise_stopped(*_):
    raise SystemExit("stopped")


def run_video_recordings(cfg, plan):
    """cfg: host, video_host, account_sid, auth_header, results_path, key_env/secret_env (names or None).
    Returns {"video_recordings": [...participants], "video_recording_rooms": [...]}."""
    n_rooms = max(1, core.parse_count_spec(plan.get("video_rec_rooms") or "1"))
    requested = core.parse_count_spec(plan["video_recordings"])
    n_rooms = rooms_for(requested, n_rooms, bool(plan.get("video_insights")))
    participants = max(n_rooms, requested)
    per_room = distribute(participants, n_rooms)
    holds_spec = plan.get("video_hold") or "5-15"
    print(f"[plan] video_recordings={participants}", flush=True)  # parsed by desktop/lib/progress.js, keep the format

    try:
        import playwright  # noqa: F401
    except ImportError as e:
        from gen import pyenv
        print(f"[debug] import playwright failed: {e!r}", flush=True)
        for line in pyenv.debug_lines():
            print(line, flush=True)
        msg = (f"Playwright is not installed for this Python ({sys.executable}). "
               f"Run: {sys.executable} -m pip install playwright")
        print(f"ERROR: {msg}", flush=True)
        return {"video_recordings": [{"index": i, "room_name": None, "room_sid": None, "identity": f"p{i + 1}",
                                      "hold_seconds": 0, "joined": False, "error": msg} for i in range(participants)],
                "video_recording_rooms": []}

    # a stopped run (SIGTERM from the desktop app) must still delete its temporary API key, so turn it into a normal exit
    signal.signal(signal.SIGTERM, _raise_stopped)
    temp_key = None
    if plan.get("video_key_env"):
        cfg = dict(cfg, key_sid=os.environ.get(plan["video_key_env"], ""), key_secret=os.environ.get(plan["video_secret_env"], ""))
        if not cfg["key_sid"] or not cfg["key_secret"]:
            raise SystemExit("The API key env vars named by --video-key-env/--video-secret-env are empty.")
    else:
        key = _api(cfg["host"], cfg["auth_header"], "POST",
                   f"/2010-04-01/Accounts/{cfg['account_sid']}/Keys.json", {"FriendlyName": "telefono-temp"})
        if not key.get("sid"):
            msg = f"could not create a temporary API key: {key.get('body')}"
            print(f"ERROR: {msg}", flush=True)
            return {"video_recordings": [{"index": i, "room_name": None, "room_sid": None, "identity": f"p{i + 1}",
                                          "hold_seconds": 0, "joined": False, "error": msg} for i in range(participants)],
                    "video_recording_rooms": []}
        temp_key = key["sid"]
        cfg = dict(cfg, key_sid=key["sid"], key_secret=key["secret"])
    try:
        entries, rooms = asyncio.run(_run(cfg, plan, n_rooms, per_room, holds_spec))
    finally:
        if temp_key:
            res = _api(cfg["host"], cfg["auth_header"], "DELETE",
                       f"/2010-04-01/Accounts/{cfg['account_sid']}/Keys/{temp_key}.json")
            print("Temporary API key removed." if not res.get("error") else f"WARNING: could not delete temporary API key {temp_key}: {res.get('body')}", flush=True)
    out = {"video_recordings": entries, "video_recording_rooms": rooms}
    if plan.get("video_compose"):
        out["video_compositions"] = compose_rooms(cfg, rooms)
    return out


def print_summary(out):
    rooms = out.get("video_recording_rooms", [])
    recs = [r for room in rooms for r in room["recordings"]]
    done = sum(1 for r in recs if r["status"] == "completed")
    joined = sum(1 for e in out.get("video_recordings", []) if e["joined"])
    print(f"Video recordings: {joined} participant(s) joined, {done}/{len(recs)} recording(s) completed")
    comps = out.get("video_compositions")
    if comps is not None:
        print(f"Video compositions: {sum(1 for c in comps if c['status'] == 'completed')}/{len(comps)} completed")

// Export / import of profiles between machines. Pure (no Electron, no Keychain), so it can be tested.
//
// A transfer file is JSON: { format, version, exportedAt, profiles: [...], credentials?: {...} }.
// Profiles hold specs and no secrets, so a file without `credentials` is safe to share.
// `credentials` is the one deliberate exception to "secrets never go in a file": it is opt-in,
// holds the Keychain items (Account SID/token, Video API key) as ONE blob encrypted with
// AES-256-GCM under a key derived from a passphrase with scrypt. No plaintext secret is ever written.
const crypto = require('node:crypto');

const FORMAT = 'telefono-profiles';
const VERSION = 1;
const MIN_PASSPHRASE = 8;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1 };
const SCRYPT_MAX_N = 2 ** 20; // a crafted file must not be able to ask for unbounded work
const AAD = Buffer.from(`${FORMAT}:${VERSION}`);

const b64 = (buf) => buf.toString('base64');
const unb64 = (s) => Buffer.from(String(s), 'base64');

const assertPassphrase = (passphrase) => {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`The passphrase must be at least ${MIN_PASSPHRASE} characters.`);
  }
};

const deriveKey = (passphrase, salt, { N, r, p }) =>
  crypto.scryptSync(passphrase.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * 1024 * 1024 });

// secrets: { [profileId]: { account: {sid, token} | null, videoKey: {sid, token} | null } }
const encryptSecrets = (secrets, passphrase) => {
  assertPassphrase(passphrase);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt, SCRYPT), iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  return { cipher: 'aes-256-gcm', kdf: 'scrypt', ...SCRYPT, salt: b64(salt), iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) };
};

const WRONG = 'Wrong passphrase, or the credentials in this file are damaged.';

const decryptSecrets = (block, passphrase) => {
  const ok = block && block.cipher === 'aes-256-gcm' && block.kdf === 'scrypt'
    && Number.isInteger(block.N) && block.N >= 2 ** 10 && block.N <= SCRYPT_MAX_N && (block.N & (block.N - 1)) === 0
    && Number.isInteger(block.r) && block.r >= 1 && block.r <= 16
    && Number.isInteger(block.p) && block.p >= 1 && block.p <= 4
    && ['salt', 'iv', 'tag', 'data'].every((k) => typeof block[k] === 'string');
  if (!ok) throw new Error('The credentials block of this file is not in a format this version understands.');
  if (typeof passphrase !== 'string' || !passphrase) throw new Error(WRONG);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(passphrase, unb64(block.salt), block), unb64(block.iv));
    decipher.setAAD(AAD);
    decipher.setAuthTag(unb64(block.tag));
    const plain = Buffer.concat([decipher.update(unb64(block.data)), decipher.final()]).toString('utf8');
    return JSON.parse(plain);
  } catch (e) {
    throw new Error(WRONG);
  }
};

// profiles: plain profile objects (already whitelisted by the caller).
// secrets: object as for encryptSecrets, or null for a secret-free export.
const buildExport = ({ profiles, secrets = null, passphrase = null, now = new Date() }) => {
  const out = { format: FORMAT, version: VERSION, exportedAt: now.toISOString(), profiles };
  if (secrets && Object.keys(secrets).length) out.credentials = encryptSecrets(secrets, passphrase);
  return JSON.stringify(out, null, 2);
};

// Returns { profiles, credentials (encrypted block or null), exportedAt }. Throws a readable error for anything else.
const parseExport = (text) => {
  if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) throw new Error('This file is too large to be a profile export.');
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error('This file is not valid JSON.');
  }
  if (!doc || doc.format !== FORMAT) throw new Error('This is not a T.E.L.E.F.O.N.O. profile export.');
  if (doc.version !== VERSION) throw new Error(`Unsupported export version ${doc.version}. Update the app and try again.`);
  if (!Array.isArray(doc.profiles)) throw new Error('The export has no profiles list.');
  return { profiles: doc.profiles, credentials: doc.credentials || null, exportedAt: doc.exportedAt || null };
};

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Decides what an import does. `existingIds`: ids already on this machine. `sanitize(p)`: whitelist copy.
// `validate(p)`: array of error strings. An id that already exists is never overwritten (skipped), and
// neither is its Keychain item. Returns { toImport: [profile], skipped: [{ name, reason }] }.
const planImport = ({ existingIds, incoming, sanitize, validate }) => {
  const seen = new Set(existingIds);
  const toImport = [];
  const skipped = [];
  for (const raw of incoming) {
    const name = raw && typeof raw.name === 'string' && raw.name.trim() ? raw.name : '(unnamed)';
    if (!raw || typeof raw !== 'object') { skipped.push({ name, reason: 'not a profile' }); continue; }
    const p = sanitize(raw);
    if (typeof p.id !== 'string' || !ID_RE.test(p.id)) { skipped.push({ name, reason: 'missing or invalid id' }); continue; }
    if (seen.has(p.id)) { skipped.push({ name, reason: 'already exists on this machine' }); continue; }
    const errors = validate(p);
    if (errors.length) { skipped.push({ name, reason: errors.join(' ') }); continue; }
    seen.add(p.id);
    toImport.push(p);
  }
  return { toImport, skipped };
};

module.exports = {
  FORMAT, VERSION, MIN_PASSPHRASE, MAX_FILE_BYTES,
  assertPassphrase, encryptSecrets, decryptSecrets, buildExport, parseExport, planImport,
};

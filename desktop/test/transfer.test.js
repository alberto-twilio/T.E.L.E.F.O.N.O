const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../lib/store');
const T = require('../lib/transfer');

const SID = `AC${'a'.repeat(32)}`;
const TOKEN = 'super-secret-token-value';
const PASS = 'correct horse battery';
const secrets = { p1: { account: { sid: SID, token: TOKEN }, videoKey: { sid: `SK${'b'.repeat(32)}`, token: 'video-secret' } } };
const profiles = [{ id: 'p1', name: 'One', tier: 'stage' }, { id: 'p2', name: 'Two', tier: 'dev' }];

test('an export without credentials has no secrets and round-trips the profiles', () => {
  const text = T.buildExport({ profiles });
  assert.ok(!text.includes('credentials'));
  const parsed = T.parseExport(text);
  assert.deepEqual(parsed.profiles, profiles);
  assert.equal(parsed.credentials, null);
});

test('encrypted credentials never appear in plaintext and decrypt with the right passphrase', () => {
  const text = T.buildExport({ profiles, secrets, passphrase: PASS });
  for (const needle of [SID, TOKEN, 'video-secret']) assert.ok(!text.includes(needle), `${needle} leaked`);
  const { credentials } = T.parseExport(text);
  assert.deepEqual(T.decryptSecrets(credentials, PASS), secrets);
});

test('a wrong or empty passphrase is rejected with a readable error', () => {
  const { credentials } = T.parseExport(T.buildExport({ profiles, secrets, passphrase: PASS }));
  assert.throws(() => T.decryptSecrets(credentials, 'not the passphrase'), /Wrong passphrase/);
  assert.throws(() => T.decryptSecrets(credentials, ''), /Wrong passphrase/);
});

test('tampered ciphertext fails authentication', () => {
  const { credentials } = T.parseExport(T.buildExport({ profiles, secrets, passphrase: PASS }));
  const data = Buffer.from(credentials.data, 'base64');
  data[0] ^= 1;
  assert.throws(() => T.decryptSecrets({ ...credentials, data: data.toString('base64') }, PASS), /Wrong passphrase/);
});

test('a short passphrase is refused when credentials are included', () => {
  assert.throws(() => T.buildExport({ profiles, secrets, passphrase: 'short' }), /at least 8/);
  assert.throws(() => T.buildExport({ profiles, secrets, passphrase: null }), /at least 8/);
});

test('a crafted file cannot request unbounded scrypt work', () => {
  const { credentials } = T.parseExport(T.buildExport({ profiles, secrets, passphrase: PASS }));
  assert.throws(() => T.decryptSecrets({ ...credentials, N: 2 ** 30 }, PASS), /not in a format/);
});

test('parseExport rejects files that are not exports', () => {
  assert.throws(() => T.parseExport('nope'), /not valid JSON/);
  assert.throws(() => T.parseExport('{"profiles":[]}'), /not a T\.E\.L\.E\.F\.O\.N\.O\. profile export/);
  assert.throws(() => T.parseExport(JSON.stringify({ format: T.FORMAT, version: 99, profiles: [] })), /Unsupported export version/);
  assert.throws(() => T.parseExport(JSON.stringify({ format: T.FORMAT, version: T.VERSION })), /no profiles list/);
});

const planWith = (existingIds, incoming, validate = () => []) =>
  T.planImport({ existingIds, incoming, sanitize: (p) => ({ ...p }), validate });

test('planImport keeps ids and skips existing, duplicate, invalid and malformed entries', () => {
  const { toImport, skipped } = planWith(['p2'], [
    { id: 'p1', name: 'One' },
    { id: 'p2', name: 'Two' },
    { id: 'p1', name: 'One again' },
    { name: 'No id' },
    { id: '../evil', name: 'Bad id' },
    { id: 'p3', name: 'Bad' },
    null,
  ], (p) => (p.id === 'p3' ? ['Name is required.'] : []));
  assert.deepEqual(toImport.map((p) => p.id), ['p1']);
  assert.deepEqual(skipped.map((s) => s.reason), [
    'already exists on this machine', 'already exists on this machine', 'missing or invalid id',
    'missing or invalid id', 'Name is required.', 'not a profile',
  ]);
});

test('store.addProfile keeps the id and never overwrites an existing profile', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telefono-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const added = store.addProfile({ id: 'abc', name: 'A', createdAt: '2024-01-01T00:00:00.000Z' });
  assert.equal(added.id, 'abc');
  assert.equal(added.createdAt, '2024-01-01T00:00:00.000Z');
  assert.equal(store.addProfile({ id: 'abc', name: 'B' }), null);
  assert.equal(store.getProfile('abc').name, 'A');
});

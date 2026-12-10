const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { createStore } = require('./lib/store');
const keychain = require('./lib/keychain');
const { createRunner } = require('./lib/runner');
const { describeAccount } = require('./lib/describe');
const transfer = require('./lib/transfer');
const { resolveCredentialIntent } = require('./lib/credintent');
const { TIERS, CATEGORIES, REGIONS, DATA_REGIONS_BY_TIER, dataRegionOf, consoleUrl, VIDEO_ROOM_TYPES, VIDEO_AUDIO_ONLY, QUICK_TESTS, DEFAULTS, needsVideoKey, validateProfile, validateCredentials } = require('./lib/args');

const PYTHON_FALLBACKS = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'];

// A Finder-launched app doesn't inherit the shell PATH, so ask a login shell
// (picks up pyenv/homebrew) and fall back to the usual locations.
const findPython = () =>
  new Promise((resolve) => {
    if (process.env.VOICEGEN_PYTHON) return resolve(process.env.VOICEGEN_PYTHON); // override, used for UI tests
    const fallback = () => resolve(PYTHON_FALLBACKS.find((p) => fs.existsSync(p)) || null);
    execFile('/bin/zsh', ['-lc', 'command -v python3'], { timeout: 5000 }, (err, stdout) => {
      const found = !err && stdout.trim().split('\n').pop();
      if (found && fs.existsSync(found)) resolve(found);
      else fallback();
    });
  });

const pythonSourceDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'py') : path.join(__dirname, '..'));

let win = null;
const send = (channel, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
};

const PROFILE_FIELDS = [
  'id', 'name', 'tier', 'dataRegion', 'categories', 'calls', 'callDuration',
  'recordingsTranscriptions', 'conferences', 'regions', 'noProdCap', 'routeNumbers',
  'videoEnabled', 'videoRooms', 'videoRoomTypes', 'videoAudioOnly', 'videoPrefix',
  'videoRecordingsEnabled', 'videoComposeEnabled', 'videoRecRooms', 'videoParticipants', 'videoHold', 'videoTempKeys', 'videoKeyHint',
];
const pickProfile = (p) => Object.fromEntries(PROFILE_FIELDS.filter((k) => k in p).map((k) => [k, p[k]]));
// what a stored profile holds beyond the editable fields (set by the app, not the form)
const STORED_EXTRAS = ['sidHint', 'accountKind', 'accountName', 'createdAt', 'updatedAt'];
const pickStored = (p) => Object.fromEntries([...PROFILE_FIELDS, ...STORED_EXTRAS].filter((k) => k in p).map((k) => [k, p[k]]));

// The userData folder (profiles, run history) predates the TELEFONO name; pin it so a
// rename never hides existing data. Tests still override it with --user-data-dir.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), 'voice-test-data-gen-desktop'));
}

const main = async () => {
  await app.whenReady();
  const store = createStore(app.getPath('userData'));
  const pythonPath = await findPython();
  const wizardPath = path.join(pythonSourceDir(), 'wizard.py');
  const runner = createRunner({ store, keychain, pythonPath, wizardPath, send });
  app.on('before-quit', () => runner.stopAll());
  // a run still marked running at startup was killed with the app; don't leave a spinner on it forever
  for (const r of store.listRuns()) {
    if (r.status === 'running') store.saveRun({ ...r, status: 'interrupted', finishedAt: new Date().toISOString() });
  }

  ipcMain.handle('app:info', () => ({
    pythonPath, wizardPath, TIERS, CATEGORIES, REGIONS, DATA_REGIONS_BY_TIER, VIDEO_ROOM_TYPES, VIDEO_AUDIO_ONLY, QUICK_TESTS, DEFAULTS,
  }));

  // credentialsStored lets the UI flag a profile whose Keychain item is gone (deleted in Keychain Access, new Mac, ...)
  ipcMain.handle('profiles:list', () =>
    Promise.all(store.listProfiles().map(async (p) => ({
      ...p,
      credentialsStored: Boolean(await keychain.getCredentials(p.id)),
      videoKeyStored: Boolean(await keychain.getCredentials(`${p.id}:videokey`)),
    }))));

  // credentials: { sid, token } on create; on edit, leave token blank to keep the stored one.
  // videoKey: { sid, secret } for a Video API key; blank on edit keeps the stored one. Stored in the Keychain like the account credentials.
  ipcMain.handle('profiles:save', async (_e, { profile, credentials, videoKey }) => {
    const clean = pickProfile(profile);
    const errors = validateProfile(clean);
    const existing = clean.id ? store.getProfile(clean.id) : null;
    const hasStored = existing ? Boolean(await keychain.getCredentials(clean.id)) : false;
    // a profile whose stored credentials went missing must get them re-entered, not silently saved without
    const stored = existing && hasStored ? await keychain.getCredentials(clean.id) : null;
    const intent = resolveCredentialIntent({ existing, stored, credentials, profile: clean });
    const { wantsCreds, creds } = intent;
    errors.push(...intent.errors);
    if (wantsCreds) errors.push(...validateCredentials(creds));
    const newKey = videoKey && videoKey.sid && videoKey.sid.trim() && videoKey.secret && videoKey.secret.trim() ? { sid: videoKey.sid.trim(), token: videoKey.secret.trim() } : null;
    if (needsVideoKey(clean)) {
      const keyStored = clean.id ? Boolean(await keychain.getCredentials(`${clean.id}:videokey`)) : false;
      if (!newKey && !keyStored) errors.push('Enter the Video API Key SID and secret, or turn on temporary API keys.');
      if (newKey && !/^SK[0-9a-f]{32}$/i.test(newKey.sid)) errors.push('The API Key SID must look like SK followed by 32 hex characters.');
    }
    if (newKey) clean.videoKeyHint = newKey.sid.slice(-4);
    if (errors.length) throw new Error(errors.join(' '));

    if (wantsCreds) {
      clean.sidHint = creds.sid.trim().slice(-4);
      // main vs subaccount is read once, when the account is added (or its token replaced); also verifies the credentials on that tier
      const info = await describeAccount({ pythonPath, wizardPath, tier: clean.tier, region: dataRegionOf(clean), creds: { sid: creds.sid.trim(), token: creds.token.trim() } });
      clean.accountKind = info.kind;
      clean.accountName = info.friendlyName;
    }
    const saved = store.saveProfile(clean);
    if (wantsCreds) await keychain.setCredentials(saved.id, { sid: creds.sid.trim(), token: creds.token.trim() });
    if (newKey) await keychain.setCredentials(`${saved.id}:videokey`, newKey);
    return saved;
  });

  // Only the SID is returned to the UI, never the token. The full SID lives in the Keychain, not in profiles.json.
  ipcMain.handle('profiles:sid', async (_e, id) => {
    const creds = await keychain.getCredentials(id);
    return creds ? creds.sid : null;
  });

  // Re-reads parent/subaccount for an existing profile with its stored credentials (read-only lookup via wizard.py).
  // Opens the account's page in the console; falls back to the console home if the SID is not readable.
  ipcMain.handle('profiles:console', async (_e, id) => {
    const profile = store.getProfile(id);
    if (!profile) return false;
    const creds = await keychain.getCredentials(id);
    const url = consoleUrl(profile.tier, creds && creds.sid && creds.sid.trim());
    if (!url) return false;
    shell.openExternal(url);
    return true;
  });
  ipcMain.handle('profiles:describe', async (_e, id) => {
    const profile = store.getProfile(id);
    if (!profile) throw new Error('Profile not found.');
    const creds = await keychain.getCredentials(id);
    if (!creds) throw new Error('No credentials stored for this profile. Edit it and re-enter them.');
    const info = await describeAccount({ pythonPath, wizardPath, tier: profile.tier, region: dataRegionOf(profile), creds });
    const saved = store.saveProfile({ id, accountKind: info.kind, accountName: info.friendlyName });
    return { profile: saved, status: info.status };
  });

  ipcMain.handle('profiles:delete', async (_e, id) => {
    store.deleteProfile(id);
    await keychain.deleteCredentials(id);
    await keychain.deleteCredentials(`${id}:videokey`);
  });

  // The caller asks the user whether to copy credentials; they are never copied implicitly.
  ipcMain.handle('profiles:duplicate', async (_e, { id, copyCredentials }) => {
    const src = store.getProfile(id);
    if (!src) throw new Error('Profile not found.');
    const creds = copyCredentials ? await keychain.getCredentials(id) : null;
    if (copyCredentials && !creds) throw new Error('This profile has no stored credentials to copy.');
    const { id: _id, createdAt, updatedAt, sidHint, accountKind, accountName, ...rest } = src;
    const copy = store.saveProfile({ ...rest, name: `${src.name} (copy)`, ...(creds ? { sidHint, accountKind, accountName } : {}) });
    if (creds) await keychain.setCredentials(copy.id, creds);
    const key = copyCredentials ? await keychain.getCredentials(`${id}:videokey`) : null;
    if (key) await keychain.setCredentials(`${copy.id}:videokey`, key);
    return copy;
  });

  // ---- Export / import of profiles (see lib/transfer.js). Credentials are opt-in and only ever written encrypted.
  const writeExportFile = (file, text) => {
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600); // the mode above only applies to a newly created file
  };

  ipcMain.handle('transfer:export', async (_e, { includeCredentials, passphrase } = {}) => {
    const profiles = store.listProfiles();
    if (!profiles.length) throw new Error('There are no profiles to export.');
    if (includeCredentials) transfer.assertPassphrase(passphrase);
    const stamp = new Date().toISOString().slice(0, 10);
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Export profiles',
      defaultPath: `telefono-profiles-${stamp}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return null;
    let secrets = null;
    if (includeCredentials) {
      secrets = {};
      for (const p of profiles) {
        const account = await keychain.getCredentials(p.id);
        const videoKey = await keychain.getCredentials(`${p.id}:videokey`);
        if (account || videoKey) secrets[p.id] = { account, videoKey };
      }
    }
    writeExportFile(filePath, transfer.buildExport({ profiles: profiles.map(pickStored), secrets, passphrase }));
    return { path: filePath, profiles: profiles.length, credentials: secrets ? Object.keys(secrets).length : 0 };
  });

  // Import is two steps: pick + read the file (kept here, never round-tripped through the UI), then apply it.
  let pendingImport = null;
  ipcMain.handle('transfer:inspect', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Import profiles',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePaths.length) return null;
    const file = filePaths[0];
    if (fs.statSync(file).size > transfer.MAX_FILE_BYTES) throw new Error('This file is too large to be a profile export.');
    const parsed = transfer.parseExport(fs.readFileSync(file, 'utf8'));
    pendingImport = parsed;
    return {
      path: file,
      exportedAt: parsed.exportedAt,
      hasCredentials: Boolean(parsed.credentials),
      profiles: parsed.profiles.map((p) => ({ name: p && typeof p.name === 'string' ? p.name : '(unnamed)', tier: p && p.tier })),
    };
  });

  // passphrase blank = import the profiles only, leave the credentials in the file unused.
  ipcMain.handle('transfer:import', async (_e, { passphrase } = {}) => {
    if (!pendingImport) throw new Error('No import file selected.');
    const { profiles: incoming, credentials } = pendingImport;
    const secrets = credentials && passphrase ? transfer.decryptSecrets(credentials, passphrase) : null; // wrong passphrase throws; the file stays selected for a retry
    const { toImport, skipped } = transfer.planImport({
      existingIds: store.listProfiles().map((p) => p.id),
      incoming,
      sanitize: (p) => pickStored(p),
      validate: (p) => validateProfile(p),
    });
    let credentialsRestored = 0;
    const warnings = [];
    for (const p of toImport) {
      store.addProfile(p);
      const s = secrets && secrets[p.id];
      if (!s) continue;
      if (s.account) {
        const errs = validateCredentials(s.account);
        if (errs.length) warnings.push(`${p.name}: ${errs.join(' ')}`);
        else { await keychain.setCredentials(p.id, { sid: s.account.sid.trim(), token: s.account.token.trim() }); credentialsRestored += 1; }
      }
      if (s.videoKey && /^SK[0-9a-f]{32}$/i.test(s.videoKey.sid || '') && s.videoKey.token) {
        await keychain.setCredentials(`${p.id}:videokey`, { sid: s.videoKey.sid, token: s.videoKey.token });
      }
    }
    pendingImport = null;
    return { imported: toImport.map((p) => ({ id: p.id, name: p.name })), skipped, credentialsRestored, warnings };
  });
  ipcMain.handle('transfer:cancel', () => { pendingImport = null; });

  ipcMain.handle('runs:list', () => store.listRuns());
  ipcMain.handle('runs:get', (_e, id) => ({
    run: store.listRuns().find((r) => r.id === id) || null,
    log: store.readLog(id),
  }));

  // Runs still executing are never deleted: their log and results are being written.
  const deletableIds = (ids) => {
    const active = new Set(runner.activeRunIds());
    return ids.filter((id) => !active.has(id));
  };
  ipcMain.handle('runs:delete', (_e, ids) => store.deleteRuns(deletableIds(Array.isArray(ids) ? ids : [])));
  ipcMain.handle('runs:clear', (_e, profileId) =>
    store.deleteRuns(deletableIds(store.listRuns().filter((r) => r.profileId === profileId).map((r) => r.id))));

  ipcMain.handle('run:start', (_e, { profileId, confirmProd, quick }) => runner.start(profileId, { confirmProd: confirmProd === true, quick: typeof quick === 'string' ? quick : null }));
  ipcMain.handle('run:stop', (_e, runId) => runner.stop(runId));

  win = new BrowserWindow({
    width: 1360,
    height: 760,
    minWidth: 820,
    minHeight: 560,
    title: 'T.E.L.E.F.O.N.O.',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
};

app.on('window-all-closed', () => {
  app.quit();
});

main();

/* global api */
const state = {
  info: null,
  profiles: [],
  runs: [],
  selectedProfileId: null,
  view: 'empty', // empty | profile | edit | run
  viewRunId: null,
  liveLog: '',
  checked: new Set(), // profile ids ticked for "Run selected"
  progress: {}, // runId -> { done, total, estimated, percent } for runs in flight
};

const $ = (sel) => document.querySelector(sel);

// tiny DOM builder; strings go through textContent so profile names can't inject markup
const h = (tag, props = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
};

// "opens in your browser" icon (box with an arrow out of its corner); built with createElementNS because h() makes HTML elements
const externalIcon = () => {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '12', height: '12', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'ext-icon' })) svg.setAttribute(k, v);
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M9 2h5v5M14 2L7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5');
  svg.append(path);
  return svg;
};

// 'partial' = the run finished but some items errored; say how many
const statusLabel = (r) => (r.status === 'partial' && r.summary ? `partial (${r.summary.errors} error${r.summary.errors === 1 ? '' : 's'})` : r.status);
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const fmtSeconds = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
const fmtDuration = (run) => {
  if (!run.finishedAt) return '';
  return fmtSeconds(Math.round((new Date(run.finishedAt) - new Date(run.startedAt)) / 1000));
};
// live elapsed time for a running run, repainted every second by the ticker below
const elapsedEl = (run) => h('span', { class: 'mono', 'data-elapsed': run.startedAt }, fmtSeconds(Math.max(0, Math.round((Date.now() - new Date(run.startedAt)) / 1000))));
setInterval(() => {
  for (const el of document.querySelectorAll('[data-elapsed]')) el.textContent = fmtSeconds(Math.max(0, Math.round((Date.now() - new Date(el.dataset.elapsed)) / 1000)));
}, 1000);
// one count cell: live done/total while the run is going, the final number after
const countCell = (r, cat, finalValue) => {
  if (r.status !== 'running') return h('td', {}, r.summary ? String(finalValue) : '–');
  const c = state.progress[r.id] && state.progress[r.id].cats && state.progress[r.id].cats[cat];
  return h('td', { 'data-count': r.id, 'data-cat': cat }, c && c.total ? `${c.done}/${c.total}` : '–');
};
// what a profile generates: Voice (any category on), Video, or both
const hasVoice = (p) => p.categories.length > 0;
const kindPills = (p) => h('div', { class: 'pills' },
  tierBadge(p.tier),
  regionBadge(p),
  kindBadge(p),
  hasVoice(p) && h('span', { class: 'pill voice', title: 'Generates Voice data' }, 'Voice'),
  p.videoEnabled && h('span', { class: 'pill video', title: 'Generates Video rooms' }, 'Video'));
const runnableNow = (p) => p.credentialsStored;
// environment and account type use the same pill as Voice/Video
const tierBadge = (tier) => h('span', { class: `pill tier ${tier}`, title: `${tier} environment` }, tier);
// data region (where the logs are stored); only shown when it isn't the default us1
const dataRegion = (p) => (p && p.dataRegion) || 'us1';
// country of the data region, shown before every profile name (display only, never part of the stored name)
const REGION_FLAGS = { us1: '🇺🇸', us2: '🇺🇸', ie1: '🇮🇪', au1: '🇦🇺' };
const REGION_COUNTRIES = { us1: 'United States', us2: 'United States', ie1: 'Ireland', au1: 'Australia' };
const flagEl = (p) => h('span', { class: 'flag', role: 'img', 'aria-label': REGION_COUNTRIES[dataRegion(p)] || dataRegion(p),
  title: `${REGION_COUNTRIES[dataRegion(p)] || dataRegion(p)} (${dataRegion(p)} data region)` }, REGION_FLAGS[dataRegion(p)] || '🏳️');
const flagged = (p, name) => [flagEl(p), ' ', name];
const regionBadge = (p) => (dataRegion(p) === 'us1' ? null
  : h('span', { class: 'pill region', title: `Data created in and logs stored in the ${dataRegion(p)} region` }, dataRegion(p)));
const kindBadge = (p) => {
  const label = { main: 'Parent', sub: 'Subaccount' }[p.accountKind];
  return label ? h('span', { class: `pill kind ${p.accountKind}`, title: p.accountName ? `${label} account: ${p.accountName}` : `${label} account` }, label) : null;
};
const CHECKED_KEY = 'checkedProfiles';
const loadChecked = () => {
  try { return new Set(JSON.parse(localStorage.getItem(CHECKED_KEY)) || []); } catch (e) { return new Set(); }
};
const saveChecked = () => {
  try { localStorage.setItem(CHECKED_KEY, JSON.stringify([...state.checked])); } catch (e) { /* convenience only */ }
};
// profiles the bulk button acts on: the ticked ones, or every runnable one if none are ticked
const runTitle = (p) => (!p.credentialsStored ? 'Re-enter credentials first' : 'Run this profile');
const runnableProfiles = () => state.profiles.filter((p) => runnableNow(p) && !busy(p));
const bulkTargets = () => {
  const ticked = runnableProfiles().filter((p) => state.checked.has(p.id));
  return ticked.length ? ticked : runnableProfiles();
};

const selected = () => state.profiles.find((p) => p.id === state.selectedProfileId) || null;
const runningRuns = (profileId) => state.runs.filter((r) => r.status === 'running' && (!profileId || r.profileId === profileId));
const spinner = (title) => h('span', { class: 'spinner', role: 'status', 'aria-label': title || 'Running', title: title || 'Running' });
// Progress bar + label for one run. Painted in place from `paintProgress`, so a
// log line arriving never re-renders a whole view.
const progressLabel = (p) => (p ? `${p.percent}%` : '');
const progressEl = (runId, { detail = false } = {}) =>
  h('span', { class: 'progress', 'data-progress': runId, 'data-detail': detail ? '1' : '' },
    h('span', { class: 'bar' }, h('i')), h('span', { class: 'pct' }));
const paintProgress = (runId) => {
  const p = state.progress[runId];
  for (const el of document.querySelectorAll(`[data-progress="${runId}"]`)) {
    el.querySelector('i').style.width = `${p ? p.percent : 0}%`;
    const detail = el.dataset.detail && p ? `  ${p.done}/${p.total}${p.estimated ? ' (estimated total)' : ''}` : '';
    el.querySelector('.pct').textContent = progressLabel(p) + detail;
  }
  for (const el of document.querySelectorAll(`[data-count="${runId}"]`)) {
    const c = p && p.cats && p.cats[el.dataset.cat];
    el.textContent = c && c.total ? `${c.done}/${c.total}` : '–';
  }
  for (const btn of document.querySelectorAll(`[data-run-btn="${runId}"]`)) btn.textContent = progressLabel(p) || '0%';
};
const canRun = () => Boolean(state.info && state.info.pythonPath);

// ------------------------------------------------------------ sidebar ----

// A profile with a run in flight shows its progress inside the (disabled) Run button, at a fixed width.
const busy = (p) => runningRuns(p.id).length > 0;
const runButton = (p, { label, small, onClick }) => {
  const run = runningRuns(p.id)[0];
  const size = small ? 'small' : 'big';
  if (run) {
    return h('button', { class: `primary run-btn running ${size}`, disabled: true, 'data-run-btn': run.id, title: 'Run in progress' },
      progressLabel(state.progress[run.id]) || '0%');
  }
  return h('button', { class: `primary run-btn ${size}`, disabled: !canRun() || !runnableNow(p), title: runTitle(p), onClick }, label);
};

const renderSidebar = () => {
  const list = $('#profile-list');
  list.replaceChildren(
    ...state.profiles.map((p) =>
      h('li', { class: p.id === state.selectedProfileId ? 'selected' : '', onClick: () => selectProfile(p.id) },
        h('input', {
          type: 'checkbox', class: 'pick', 'aria-label': `Select ${p.name}`, title: runnableNow(p) ? 'Include in Run selected' : 'No credentials',
          checked: runnableNow(p) && state.checked.has(p.id), disabled: !runnableNow(p),
          onClick: (e) => e.stopPropagation(),
          onChange: (e) => {
            if (e.target.checked) state.checked.add(p.id); else state.checked.delete(p.id);
            saveChecked();
            renderSidebar();
          },
        }),
        h('div', { class: 'info' },
          h('div', { class: 'name' }, ...flagged(p, p.name)),
          kindPills(p)),
        p.credentialsStored ? null : h('span', { class: 'badge warn', title: 'Credentials missing from the Keychain' }, 'no creds'),
        runButton(p, { label: 'Run', small: true, onClick: (e) => { e.stopPropagation(); requestRun(p); } }))));
  const runnable = runnableProfiles();
  const ticked = runnable.filter((p) => state.checked.has(p.id));
  const all = $('#run-all');
  all.disabled = !canRun() || runnable.length === 0;
  all.textContent = ticked.length ? `Run selected (${ticked.length})` : runnable.length ? `Run all (${runnable.length})` : 'Run all';
  $('#env-note').textContent = state.info && !state.info.pythonPath ? 'python3 not found. Runs are disabled.' : '';
};

// --------------------------------------------------------- main views ----

const renderMain = () => {
  renderMainInner();
  for (const id of Object.keys(state.progress)) paintProgress(id);
};

const renderMainInner = () => {
  const main = $('#main');
  if (state.view === 'edit') return main.replaceChildren(editView(selectedForEdit));
  if (state.view === 'run') return main.replaceChildren(runView());
  const p = selected();
  if (state.view === 'profile' && p) return main.replaceChildren(profileView(p));
  main.replaceChildren(h('div', { class: 'empty' },
    h('h2', {}, 'No profile selected'),
    h('p', {}, 'A profile stores an environment, credentials and a plan, so a recurring batch is one click.'),
    h('button', { class: 'primary', onClick: () => startEdit(null) }, 'Create a profile')));
};

// Full Account SID, read from the Keychain on demand (profiles.json only keeps the last 4).
// Shows the short form until it arrives, or if there is nothing stored.
const sidCache = {};
const accountSid = (p) => {
  const el = h('span', { class: 'mono sid' }, sidCache[p.id] || `AC…${p.sidHint || '????'}`);
  if (p.credentialsStored && !sidCache[p.id]) {
    api.getProfileSid(p.id).then((sid) => {
      if (!sid) return;
      sidCache[p.id] = sid;
      el.textContent = sid;
    });
  }
  return el;
};

// Link next to the Account SID that opens this account's page in the console
const consoleLink = (p) => h('a', {
  href: '#', class: 'ext-link', title: `Open this account in the ${p.tier} Twilio console`,
  onClick: (e) => { e.preventDefault(); api.openConsole(p.id); },
}, 'Open in 1C', externalIcon());

const profileView = (p) => {
  const runs = state.runs.filter((r) => r.profileId === p.id);
  const recs = p.videoEnabled && p.videoRecordingsEnabled;
  const groups = [
    { items: [['Account SID', h('div', { class: 'row' }, accountSid(p), consoleLink(p)), true], ['Environment', tierBadge(p.tier)], ['Data region', dataRegion(p)]] },
    { title: 'Voice', items: [
      ['Calls', p.categories.includes('calls') ? `${p.calls}  (duration ${p.callDuration})` : 'off'],
      ['Recordings / transcriptions', p.categories.includes('recordings_transcriptions') ? p.recordingsTranscriptions : 'off'],
      ['Conferences', p.categories.includes('conferences')
        ? `${p.conferences}${p.regions && p.regions.length ? `  (${p.regions.join(', ')})` : ''}` : 'off'],
      ['Number routing', p.routeNumbers ? `inbound voice set to ${dataRegion(p)} before each run` : 'left as is'],
    ] },
    { title: 'Video', items: [
      ['Rooms', p.videoEnabled ? p.videoRooms : 'off'],
      ['Compositions', recs ? (p.videoComposeEnabled ? 'yes' : 'no') : 'off'],
      ['Recordings', recs ? `Participants ${p.videoParticipants}  ·  Rooms ${p.videoRecRooms}  ·  Hold ${p.videoHold}s` : 'off', true],
    ] },
  ];
  if (p.tier === 'prod') groups.push({ items: [['Prod caps', p.noProdCap ? 'lifted (--no-prod-cap)' : '30 per category, 5m per call']] });

  return h('div', {},
    h('div', { class: 'row spread' },
      h('div', { class: 'row' }, h('h2', {}, ...flagged(p, p.name)), tierBadge(p.tier), regionBadge(p), kindBadge(p), runningRuns(p.id).length > 0 && h('span', { class: 'running-tag' }, spinner(), `${runningRuns(p.id).length} running`)),
      h('div', { class: 'row' },
        runButton(p, { label: 'Run now', onClick: () => requestRun(p) }),
        h('button', { onClick: () => startEdit(p) }, 'Edit'),
        h('button', { disabled: !p.credentialsStored || !canRun(), title: p.credentialsStored ? 'Read whether this is a parent or a subaccount' : 'No credentials', onClick: (e) => checkAccount(p, e.currentTarget) }, 'Check account'),
        h('button', { onClick: () => confirmDuplicate(p) }, 'Duplicate'),
        h('button', { class: 'danger', onClick: () => confirmDelete(p) }, 'Delete'))),
    p.credentialsStored ? null : h('div', { class: 'callout mt-14' },
      'The Account SID and Auth Token for this profile are not in the Keychain, so it cannot run. ',
      h('a', { href: '#', onClick: (e) => { e.preventDefault(); startEdit(p); } }, 'Edit the profile and enter them again.')),
    h('div', { class: 'card mt-16' },
      groups.map((g, i) => h('div', { class: i ? 'summary-group' : '' },
        g.title && h('h3', { class: 'summary-title' }, g.title),
        h('div', { class: 'grid' }, g.items.map(([k, v, wide]) => h('div', { class: wide ? 'span-all' : '' }, h('div', { class: 'muted small' }, k), h('div', {}, v))))))),
    h('p', { class: 'muted small' }, 'Ranges like 10-30 are re-rolled fresh on every run, never frozen.'),
    h('h3', {}, 'Quick test'),
    h('p', { class: 'muted small' }, 'Generate a single item to check this profile works, without a full run.'),
    quickTestControl(p),
    h('h3', { class: 'mt-16' }, 'Run history'),
    runs.length === 0 ? h('p', { class: 'muted' }, 'No runs yet.') : runsTable(runs));
};

// One item of one kind, to check a profile works without a full run. Goes through the same prod confirmation.
const quickKind = { value: 'call' };
const quickTestControl = (p) => {
  const select = h('select', { id: 'quick-kind', class: 'quick-select', title: 'What to generate in a quick test (a single item)' },
    Object.entries(state.info.QUICK_TESTS).map(([value, label]) => h('option', { value, selected: value === quickKind.value }, label)));
  select.addEventListener('change', () => { quickKind.value = select.value; });
  const ok = canRun() && runnableNow(p);
  return h('div', { class: 'row gap-6 nowrap' }, select,
    h('button', { disabled: !ok, title: 'Generate a single item of the selected kind, ignoring the profile\'s counts', onClick: () => requestRun(p, quickKind.value) }, 'Generate'));
};

const runsTable = (runs) =>
  h('div', {},
    h('div', { class: 'card tight' },
    h('table', {},
      h('thead', {}, h('tr', {}, ['Started', 'Status', 'Duration', 'Calls', 'Rec.', 'Conf.', 'Rooms', 'Video rec.', 'Comp.', 'Errors', 'Actions'].map((t) => h('th', {}, t)))),
      h('tbody', {}, runs.map((r) => {
        const s = r.summary;
        return h('tr', { onClick: () => openRun(r.id) },
          h('td', {}, fmtTime(r.startedAt), r.quickTest && h('span', { title: `Quick test: ${(state.info.QUICK_TESTS[r.quickTest] || r.quickTest).toLowerCase()}` }, ' ⚡')),
          h('td', { class: `status-${r.status}` }, r.status === 'running' ? h('span', { class: 'row gap-6' }, spinner(), progressEl(r.id)) : statusLabel(r)),
          h('td', {}, r.status === 'running' ? elapsedEl(r) : fmtDuration(r)),
          countCell(r, 'calls', s && s.calls),
          countCell(r, 'rec_trans', s && s.recordings),
          countCell(r, 'conf', s && s.conferences),
          countCell(r, 'video_rooms', s && (s.videoRooms || 0)),
          countCell(r, 'video_recordings', s && (s.videoRecordings || 0)),
          countCell(r, 'video_compositions', s && (s.videoCompositions || 0)),
          h('td', {}, s ? String(s.errors) : '–'),
          h('td', {}, r.status === 'running' ? null
            : h('button', { class: 'small danger', title: 'Delete this run from the history', onClick: (e) => { e.stopPropagation(); confirmDeleteRun(r); } }, 'Delete')));
      })))),
    h('div', { class: 'row mt-12' },
      h('button', { class: 'danger', disabled: runs.every((r) => r.status === 'running'), onClick: () => confirmClearRuns(runs) }, 'Delete all history')));

const confirmDeleteRun = (r) => showDialog([
  h('h2', {}, 'Delete this run?'),
  h('p', { class: 'muted' }, `${r.profileName}, started ${fmtTime(r.startedAt)}. Its log and results are removed for good.`),
  h('div', { class: 'actions' },
    h('button', { onClick: closeDialog }, 'Cancel'),
    h('button', { class: 'danger', onClick: async () => { closeDialog(); await api.deleteRuns([r.id]); await reload(); } }, 'Delete'))]);

const confirmClearRuns = (runs) => {
  const deletable = runs.filter((r) => r.status !== 'running');
  const skipped = runs.length - deletable.length;
  showDialog([
    h('h2', {}, 'Delete the whole history?'),
    h('p', { class: 'muted' }, `${deletable.length} run${deletable.length === 1 ? '' : 's'} of "${runs[0].profileName}" will be removed, with their logs and results. This cannot be undone.`),
    skipped ? h('p', { class: 'muted small' }, `${skipped} run${skipped === 1 ? ' is' : 's are'} still running and will be kept.`) : null,
    h('div', { class: 'actions' },
      h('button', { onClick: closeDialog }, 'Cancel'),
      h('button', { class: 'danger', onClick: async () => { closeDialog(); await api.clearRuns(runs[0].profileId); await reload(); } }, 'Delete all'))]);
};

const runView = () => {
  const run = state.runs.find((r) => r.id === state.viewRunId);
  const live = run && run.status === 'running';
  const log = h('pre', { class: 'log', id: 'log' }, state.liveLog || (live ? 'Starting…' : '(no output)'));
  queueMicrotask(() => { log.scrollTop = log.scrollHeight; });
  return h('div', { class: 'run-view' },
    h('div', { class: 'row spread' },
      h('div', { class: 'row' },
        h('h2', {}, ...(run ? flagged(run, run.profileName) : ['Run'])),
        run && tierBadge(run.tier),
        run && regionBadge(run),
        run && h('span', { class: `status-${run.status}` }, live ? h('span', { class: 'row gap-6' }, spinner(), 'running') : statusLabel(run))),
      
      h('div', { class: 'row' },
        live && h('button', { class: 'danger', onClick: () => api.stopRun(run.id) }, 'Stop'),
        h('button', { onClick: () => { state.view = selected() ? 'profile' : 'empty'; renderMain(); } }, 'Back'))),
    live && h('div', { class: 'progress-block' }, progressEl(run.id, { detail: true })),
    run && h('p', { class: 'muted small' },
      `Started ${fmtTime(run.startedAt)}`, run.finishedAt ? ` · took ${fmtDuration(run)}` : live ? [' · elapsed ', elapsedEl(run)] : ''),
    log);
};

// --------------------------------------------------------- edit form -----

let selectedForEdit = null;

const startEdit = (p) => {
  selectedForEdit = p;
  state.view = 'edit';
  renderMain();
};

const editView = (existing) => {
  const D = state.info.DEFAULTS;
  const p = existing || {
    name: '', tier: 'stage', categories: [...state.info.CATEGORIES], calls: D.calls, callDuration: D.callDuration,
    recordingsTranscriptions: D.recordingsTranscriptions, conferences: D.conferences, regions: [], noProdCap: false, routeNumbers: false,
    videoEnabled: false,
  };
  const V = (k) => (p[k] != null ? p[k] : D[k]);
  const field = (label, input, hint) => h('div', {}, h('label', {}, label), input, hint && h('div', { class: 'hint' }, hint));
  const text = (id, value, type = 'text') => h('input', { type, id, value: value ?? '', autocomplete: 'off', spellcheck: 'false' });

  // detail fields are always folded away by default (new and existing profiles), so the form stays short
  const customize = (...children) => h('details', { class: 'customize' }, h('summary', {}, 'Customize'), ...children);

  const tier = h('select', { id: 'f-tier' }, state.info.TIERS.map((t) => h('option', { value: t, selected: t === p.tier }, t)));
  // Data region: where calls are created and their logs stored. Options depend on the environment.
  const regionSelect = h('select', { id: 'f-data-region' });
  const fillRegions = (keep) => {
    const options = state.info.DATA_REGIONS_BY_TIER[tier.value] || ['us1'];
    const pick = options.includes(keep) ? keep : options[0];
    regionSelect.replaceChildren(...options.map((r) => h('option', { value: r, selected: r === pick }, `${REGION_FLAGS[r] || ''} ${r}`.trim())));
    regionSelect.disabled = options.length < 2;
  };
  fillRegions(dataRegion(p));
  tier.addEventListener('change', () => fillRegions(regionSelect.value));
  const regionHint = h('div', { class: 'hint', id: 'region-hint' });
  const syncRegionHint = () => {
    const r = regionSelect.value;
    const moved = existing && p.credentialsStored && r !== dataRegion(p);
    regionHint.textContent = (r === 'us1' ? 'Where calls are created and their logs stored. us1 is the default.'
      : `Logs land in ${r}. Auth Tokens are per region: use this account's ${r} token. Voice only, Video stays in us1.`)
      + (moved ? ` Changing the region needs the ${r} Auth Token below.` : '');
  };
  regionSelect.addEventListener('change', syncRegionHint);
  tier.addEventListener('change', syncRegionHint);
  queueMicrotask(syncRegionHint);
  const routeHint = h('div', { class: 'hint' });
  const routeWrap = h('div', { id: 'route-wrap' },
    h('label', { class: 'check' },
      h('input', { type: 'checkbox', id: 'f-route', checked: Boolean(p.routeNumbers) }),
      'Route the numbers to this data region'),
    routeHint);
  const syncRouteHint = () => {
    routeHint.textContent = `Before each run, sets the inbound voice region of the numbers it uses to ${regionSelect.value} where it differs. `
      + 'Without it, calls to a number routed elsewhere fail with SIP 404 (no recordings or conferences). The route is per number, for the whole account.';
  };
  regionSelect.addEventListener('change', syncRouteHint);
  tier.addEventListener('change', syncRouteHint);
  queueMicrotask(syncRouteHint);

  const checks = (name, all, chosen, labels = {}) =>
    h('div', { class: 'row' }, all.map((v) =>
      h('label', { class: 'check' }, h('input', { type: 'checkbox', name, value: v, checked: chosen.includes(v) }), labels[v] || v)));

  // The Account SID is fixed once a profile has stored credentials: another account means another profile.
  const sidLocked = Boolean(existing && p.credentialsStored);
  const sidInput = text('f-sid', sidLocked ? (sidCache[p.id] || `AC…${p.sidHint}`) : '');
  if (sidLocked) {
    sidInput.disabled = true; // greyed out: the SID is fixed once a profile has credentials
    sidInput.classList.add('mono');
    if (!sidCache[p.id]) api.getProfileSid(p.id).then((sid) => { if (sid) { sidCache[p.id] = sid; sidInput.value = sid; } });
  }
  const sidField = field('Account SID', sidInput, sidLocked
    ? 'Fixed for this profile. To use another account, create a new profile. Enter a new Auth Token below to replace the token.'
    : existing && p.sidHint ? `Re-enter the SID this profile was created with (ending ${p.sidHint}).` : 'AC followed by 32 hex characters. It cannot be changed afterwards.');

  // The stored token is never read back into the UI; asterisks are a placeholder, so empty still means "keep".
  const tokenInput = text('f-token', '', 'password');
  if (sidLocked) tokenInput.setAttribute('placeholder', '*'.repeat(32));

  const errorBox = h('ul', { class: 'errors', id: 'form-errors' });
  // a copy next to the Save button: the form is long and the box at the bottom is easy to miss
  const topErrors = h('ul', { class: 'errors', id: 'form-errors-top', role: 'alert' });
  const noCap = h('div', { id: 'nocap-wrap' },
    h('label', { class: 'check' },
      h('input', { type: 'checkbox', id: 'f-nocap', checked: Boolean(p.noProdCap) }),
      'Lift the prod caps (30 per category, 5m per call)'),
    h('div', { class: 'hint' }, 'Only lifts the caps. Every prod run still needs you to type PROD.'));
  const syncNoCap = () => { noCap.style.display = tier.value === 'prod' ? '' : 'none'; };
  tier.addEventListener('change', syncNoCap);
  queueMicrotask(syncNoCap);

  // Voice and Video are independent sections; each has an on/off checkbox, and fields that don't apply are disabled.
  const voiceOn = h('input', { type: 'checkbox', id: 'f-voice-on', checked: p.categories.length > 0 });
  const catBoxes = checks('categories', state.info.CATEGORIES, p.categories.length ? p.categories : state.info.CATEGORIES,
    { recordings_transcriptions: 'recordings/transcriptions' });
  const voiceInputs = {
    calls: [text('f-calls', p.calls), text('f-duration', p.callDuration)],
    recordings_transcriptions: [text('f-rec', p.recordingsTranscriptions)],
    conferences: [text('f-conf', p.conferences)],
  };
  const regionBoxes = checks('regions', state.info.REGIONS, p.regions || []);
  const catChecked = (c) => Boolean(catBoxes.querySelector(`input[value=${c}]`).checked);
  const syncVoice = () => {
    const on = voiceOn.checked;
    for (const box of catBoxes.querySelectorAll('input')) box.disabled = !on;
    for (const [cat, inputs] of Object.entries(voiceInputs)) for (const i of inputs) i.disabled = !(on && catChecked(cat));
    for (const box of regionBoxes.querySelectorAll('input')) box.disabled = !(on && catChecked('conferences'));
  };
  voiceOn.addEventListener('change', syncVoice);
  catBoxes.addEventListener('change', syncVoice);
  queueMicrotask(syncVoice);
  const voiceSection = h('div', { class: 'section' },
    h('h3', {}, 'Voice'),
    h('label', { class: 'check' }, voiceOn, 'Generate Voice data (calls, recordings, conferences)'),
    h('div', { class: 'hint' }, 'With the defaults every category runs with random counts and durations.'),
    customize(
      h('div', { class: 'mt-12' }, catBoxes),
      h('div', { class: 'grid mt-12' },
        field('Calls', voiceInputs.calls[0], 'Number, min-max range, or 0.'),
        field('Call duration', voiceInputs.calls[1], 'Range like 1s-3m. Applies to completed calls.'),
        field('Recordings / transcriptions', voiceInputs.recordings_transcriptions[0]),
        field('Conferences', voiceInputs.conferences[0])),
      h('div', { class: 'mt-12' }, h('label', {}, 'Conference media regions (optional)'), regionBoxes,
        h('div', { class: 'hint' }, 'Only where the conference audio is mixed. The logs stay in the data region.'))));

  const videoOn = h('input', { type: 'checkbox', id: 'f-video-on', checked: Boolean(p.videoEnabled) });
  const recOn = h('input', { type: 'checkbox', id: 'f-video-rec-on', checked: p.videoRecordingsEnabled === true });
  const composeOn = h('input', { type: 'checkbox', id: 'f-video-compose-on', checked: p.videoComposeEnabled === true });
  const tempKeys = h('input', { type: 'checkbox', id: 'f-video-tempkeys', checked: p.videoTempKeys !== false });
  const videoText = {
    rooms: text('f-video-rooms', V('videoRooms')),
    recRooms: text('f-video-recrooms', V('videoRecRooms')),
    participants: text('f-video-participants', V('videoParticipants')),
    hold: text('f-video-hold', V('videoHold')),
    prefix: text('f-video-prefix', V('videoPrefix')),
    keySid: text('f-video-keysid', ''),
    keySecret: text('f-video-keysecret', '', 'password'),
  };
  videoText.keySid.placeholder = p.videoKeyStored ? `SK…${p.videoKeyHint || ''} (stored)` : 'SKxxxxxxxx…';
  videoText.keySecret.placeholder = p.videoKeyStored ? '•••••••• (stored; leave blank to keep)' : 'API key secret';
  const videoTypeBoxes = checks('videoRoomTypes', state.info.VIDEO_ROOM_TYPES, p.videoRoomTypes || [],
    { 'group-small': 'group-small (legacy)', 'peer-to-peer': 'peer-to-peer (legacy)' });
  const audioOnly = h('select', { id: 'f-video-audioonly' }, Object.entries(state.info.VIDEO_AUDIO_ONLY).map(([value, label]) =>
    h('option', { value, selected: value === (p.videoAudioOnly || 'auto') }, label)));
  const keyFields = h('div', { class: 'grid mt-12' },
    field('API Key SID', videoText.keySid, 'Stored in the macOS Keychain, never in the profile file.'),
    field('API Key secret', videoText.keySecret));
  const videoNote = h('div', { class: 'hint', id: 'video-note' });
  const syncVideo = () => {
    const prod = tier.value === 'prod';
    const us1 = regionSelect.value === 'us1';
    if (!us1) videoOn.checked = false;
    videoOn.disabled = !us1;
    const on = videoOn.checked;
    const rec = on && recOn.checked;
    recOn.disabled = !on;
    tempKeys.disabled = !rec;
    composeOn.disabled = !rec;
    for (const i of [videoText.rooms, videoText.prefix, ...videoTypeBoxes.querySelectorAll('input')]) i.disabled = !on;
    for (const i of [videoText.recRooms, videoText.participants, videoText.hold]) i.disabled = !rec;
    keyFields.style.display = rec && !tempKeys.checked ? '' : 'none';
    for (const i of [videoText.keySid, videoText.keySecret]) i.disabled = !(rec && !tempKeys.checked);
    videoNote.textContent = (!us1 ? `Video is only supported in the us1 data region; this profile uses ${regionSelect.value}. ` : '') + (prod ? 'On prod, each Video category is capped at 30 per run unless the profile lifts the caps, and every run asks for PROD confirmation. ' : '')
      + 'Creates empty rooms, and optionally rooms where participants join a headless browser so Twilio records them (needs Playwright).';
  };
  tier.addEventListener('change', syncVideo);
  regionSelect.addEventListener('change', syncVideo);
  videoOn.addEventListener('change', syncVideo);
  recOn.addEventListener('change', () => {
    syncVideo();
    if (!recOn.checked) return;
    showNotice('notice.playwright', 'Playwright is required', [
      h('p', {}, 'Video recordings need participants to join the rooms from a headless browser, which uses Playwright. Without it these items fail and the run ends as partial.'),
      h('p', {}, 'Install it once for the python3 this app uses:'),
      h('pre', { class: 'log' }, 'pip3 install playwright'),
      h('p', { class: 'muted small' }, 'It reuses a Chromium already in ~/Library/Caches/ms-playwright; otherwise also run: python3 -m playwright install chromium')],
    () => showNotice('notice.macos-permissions', 'macOS may ask for permissions', [
      h('p', {}, 'The first time you run it, macOS may ask permission for "Electron" (this app) to:'),
      h('ul', {},
        h('li', {}, 'Find devices on local networks: choose Allow. Stage and dev servers sit on private VPN addresses, and without it participants may not be able to connect.'),
        h('li', {}, 'Use the microphone or camera: it uses a fake camera and mic and records nothing from your machine, so either answer is fine.')),
      h('p', {}, 'You can change them later in System Settings > Privacy & Security.')]));
  });
  tempKeys.addEventListener('change', syncVideo);
  queueMicrotask(syncVideo);
  const videoSection = h('div', { class: 'section' },
    h('h3', {}, 'Video'),
    h('label', { class: 'check' }, videoOn, 'Generate Video (rooms and recordings)'),
    videoNote,
    customize(
      h('div', { class: 'grid mt-12' },
        field('Empty rooms', videoText.rooms, 'Number or min-max range, 0 to skip. Re-rolled every run.'),
        field('Room name prefix', videoText.prefix, 'Rooms are named <prefix>-<stamp>-<n>.')),
      h('div', { class: 'mt-12' }, field('AudioOnly flag for empty rooms', audioOnly, 'Legacy room types reject the flag with error 53124. If they fail with it, try "Always send AudioOnly=false" or "Never send it".')),
      h('div', { class: 'mt-12' }, h('label', {}, 'Room types for empty rooms (none ticked = group only). Legacy types fail with error 53126 on accounts that started using Video after Oct 21 2024.'), videoTypeBoxes),
      h('label', { class: 'check mt-12' }, recOn, 'Rooms with participants and recordings'),
      h('div', { class: 'grid mt-12' },
        field('Recorded rooms', videoText.recRooms),
        field('Participants', videoText.participants, 'Spread over the recorded rooms. Each yields a video and an audio recording.'),
        field('Hold time (s)', videoText.hold, 'How long each participant stays connected.')),
      h('label', { class: 'check mt-12' }, composeOn, 'Compose each recorded room into one mp4 (Video Compositions)'),
      h('label', { class: 'check mt-12' }, tempKeys, 'Generate temporary API keys (created for the run, deleted after)'),
      keyFields));

  const form = h('div', { class: 'card mt-16' },
    h('div', { class: 'grid' },
      field('Name', text('f-name', p.name)),
      field('Environment', tier, 'The environment these credentials belong to. Never guessed.'),
      h('div', {}, h('label', {}, 'Data region'), regionSelect, regionHint)),
    routeWrap,
    noCap,
    h('h3', {}, existing ? 'Credentials (stored in the macOS Keychain)' : 'Credentials (stored in the macOS Keychain)'),
    h('div', { class: 'grid' },
      sidField,
      field('Auth Token', tokenInput, existing && p.credentialsStored ? 'Leave blank to keep the stored one.' : 'The account type (parent or subaccount) is read from Twilio when you save.')),
    voiceSection,
    videoSection,
    errorBox);

  const collect = () => {
    const checked = (name) => [...document.querySelectorAll(`input[name=${name}]:checked`)].map((i) => i.value);
    const val = (id) => $(id).value;
    return {
      profile: {
        ...(existing ? { id: existing.id } : {}),
        name: val('#f-name').trim(), tier: tier.value, dataRegion: regionSelect.value, categories: voiceOn.checked ? checked('categories') : [],
        calls: val('#f-calls').trim(), callDuration: val('#f-duration').trim(),
        recordingsTranscriptions: val('#f-rec').trim(), conferences: val('#f-conf').trim(),
        regions: checked('regions'), noProdCap: tier.value === 'prod' && $('#f-nocap').checked, routeNumbers: $('#f-route').checked,
        videoEnabled: videoOn.checked,
        videoRooms: val('#f-video-rooms').trim(), videoRoomTypes: checked('videoRoomTypes'), videoAudioOnly: val('#f-video-audioonly'),
        videoPrefix: val('#f-video-prefix').trim(),
        videoRecordingsEnabled: recOn.checked, videoComposeEnabled: composeOn.checked, videoRecRooms: val('#f-video-recrooms').trim(),
        videoParticipants: val('#f-video-participants').trim(), videoHold: val('#f-video-hold').trim(),
        videoTempKeys: tempKeys.checked,
        ...(existing && existing.videoKeyHint ? { videoKeyHint: existing.videoKeyHint } : {}),
      },
      videoKey: tempKeys.checked ? null : { sid: val('#f-video-keysid').trim(), secret: val('#f-video-keysecret').trim() },
      credentials: { sid: val('#f-sid').trim(), token: val('#f-token').trim() },
    };
  };

  const saveBtn = h('button', { class: 'primary', onClick: () => save() }, 'Save');
  const save = async () => {
    errorBox.replaceChildren();
    topErrors.replaceChildren();
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…'; // verifying the account on Twilio can take a few seconds
    try {
      const saved = await api.saveProfile(collect());
      delete sidCache[saved.id]; // SID may have changed
      await reload();
      selectProfile(saved.id);
    } catch (e) {
      const msg = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      const items = () => msg.split(/(?<=\.)\s+/).map((m) => h('li', {}, m));
      errorBox.replaceChildren(...items());
      topErrors.replaceChildren(h('li', {}, 'Not saved:'), ...items());
      topErrors.scrollIntoView({ block: 'nearest' });
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
    }
  };

  return h('div', {},
    h('div', { class: 'row spread' }, h('h2', {}, existing ? `Edit ${existing.name}` : 'New profile'),
      h('div', { class: 'row' },
        h('button', { onClick: () => { state.view = selected() ? 'profile' : 'empty'; renderMain(); } }, 'Cancel'),
        saveBtn)),
    topErrors,
    form);
};

// --------------------------------------------------------- dialogs -------

const showDialog = (content) => {
  const d = $('#dialog');
  d.replaceChildren(...content.filter(Boolean));
  if (!d.open) d.showModal();
  return d;
};
const closeDialog = () => $('#dialog').close();

// An informational popup with a "Don't show this again" box (remembered per notice in localStorage).
// `then` runs once it closes, however it was closed, so notices can be chained one popup at a time.
const noticeHidden = (key) => {
  try { return localStorage.getItem(key) === 'hidden'; } catch (e) { return false; }
};
const showNotice = (key, title, body, then) => {
  if (noticeHidden(key)) { if (then) then(); return; }
  const dontShow = h('input', { type: 'checkbox', id: 'notice-dont-show' });
  const d = showDialog([h('h2', {}, title), ...body,
    h('label', { class: 'check mt-12' }, dontShow, "Don't show this again"),
    h('div', { class: 'actions' }, h('button', { class: 'primary', onClick: closeDialog }, 'Got it'))]);
  d.addEventListener('close', () => {
    if (dontShow.checked) { try { localStorage.setItem(key, 'hidden'); } catch (e) { /* convenience only */ } }
    if (then) then();
  }, { once: true });
};

const checkAccount = async (p, btn) => {
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const { profile, status } = await api.describeProfile(p.id);
    await reload();
    const label = { main: 'Parent account', sub: 'Subaccount' }[profile.accountKind] || 'Account type unknown';
    showDialog([h('h2', {}, 'Account checked'),
      h('p', {}, `${label}${profile.accountName ? `: ${profile.accountName}` : ''}${status ? ` (${status})` : ''}.`),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onClick: closeDialog }, 'OK'))]);
  } catch (e) {
    const msg = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    btn.disabled = false;
    btn.textContent = 'Check account';
    showDialog([h('h2', {}, 'Could not check the account'), h('p', {}, msg),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onClick: closeDialog }, 'OK'))]);
  }
};

const duplicate = async (p, copyCredentials) => {
  closeDialog();
  try {
    const copy = await api.duplicateProfile({ id: p.id, copyCredentials });
    await reload();
    selectProfile(copy.id);
    // not copying means the new profile has none yet: go straight to entering them
    if (!copyCredentials) startEdit(state.profiles.find((x) => x.id === copy.id));
  } catch (e) {
    const msg = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    showDialog([h('h2', {}, 'Could not duplicate'), h('p', {}, msg),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onClick: closeDialog }, 'OK'))]);
  }
};

const confirmDuplicate = (p) => {
  showDialog([
    h('h2', {}, `Duplicate "${p.name}"`),
    p.credentialsStored
      ? h('p', {}, 'Copy authentication data?')
      : h('p', {}, 'This profile has no stored credentials, so the copy will need its own.'),
    h('div', { class: 'actions' },
      h('button', { onClick: closeDialog }, 'Cancel'),
      h('button', { class: p.credentialsStored ? '' : 'primary', onClick: () => duplicate(p, false) }, "Don't copy"),
      p.credentialsStored && h('button', { class: 'primary', onClick: () => duplicate(p, true) }, 'Copy')),
  ]);
};

// Run every profile that can run, in parallel. One dialog covers the whole click:
// it names each profile, and if any is prod, PROD must be typed (that is what
// passes --confirm-prod for those runs). Profiles without credentials are skipped.
const requestRunAll = () => {
  const targets = bulkTargets();
  const usingSelection = targets.some((p) => state.checked.has(p.id));
  const skipped = usingSelection ? [] : state.profiles.filter((p) => !p.credentialsStored);
  if (!targets.length) return;
  const prod = targets.filter((p) => p.tier === 'prod');

  const go = h('button', { class: 'primary', disabled: prod.length > 0, onClick: () => { closeDialog(); doRunAll(targets); } },
    `Run ${targets.length}`);
  const content = [
    h('h2', {}, `Run ${usingSelection ? 'the ' : ''}${targets.length} ${usingSelection ? 'selected ' : ''}profile${targets.length > 1 ? 's' : ''} at once?`),
    h('ul', { class: 'run-all-list' }, targets.map((p) => h('li', {}, ...flagged(p, p.name), h('span', { class: `badge ${p.tier} tag` }, p.tier)))),
    skipped.length ? h('p', { class: 'muted small' }, `Skipped (no credentials): ${skipped.map((p) => p.name).join(', ')}`) : null,
  ];
  let input = null;
  if (prod.length) {
    input = h('input', { type: 'text', id: 'prod-confirm', autocomplete: 'off', spellcheck: 'false', placeholder: 'PROD' });
    input.addEventListener('input', () => { go.disabled = input.value !== 'PROD'; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!go.disabled) go.click(); } });
    content.push(
      h('p', {}, `${prod.length} of these ${prod.length > 1 ? 'are' : 'is'} PRODUCTION: real calls, real numbers, real cost.`),
      h('label', { for: 'prod-confirm' }, 'Type PROD in capitals to continue'),
      input);
  }
  content.push(h('div', { class: 'actions' }, h('button', { onClick: closeDialog }, 'Cancel'), go));
  showDialog(content);
  if (input) input.focus();
};

const doRunAll = async (targets) => {
  const results = await Promise.allSettled(
    targets.map((p) => api.startRun({ profileId: p.id, confirmProd: p.tier === 'prod' })));
  await reload();
  const failed = results
    .map((res, i) => (res.status === 'rejected' ? `${targets[i].name}: ${String(res.reason.message || res.reason).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}` : null))
    .filter(Boolean);
  if (failed.length) {
    showDialog([h('h2', {}, 'Some runs could not start'), h('ul', {}, failed.map((f) => h('li', {}, f))),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onClick: closeDialog }, 'OK'))]);
  }
};

const confirmDelete = (p) => {
  showDialog([
    h('h2', {}, `Delete "${p.name}"?`),
    h('p', { class: 'muted' }, 'This removes the profile and its stored credentials. Run history is kept.'),
    h('div', { class: 'actions' },
      h('button', { onClick: closeDialog }, 'Cancel'),
      h('button', { class: 'danger', onClick: async () => {
        await api.deleteProfile(p.id);
        closeDialog();
        state.selectedProfileId = null; state.view = 'empty';
        await reload();
      } }, 'Delete')),
  ]);
};

// Prod needs PROD typed on every run, mirroring gen/safety.confirm_prod. The
// check is repeated by wizard.py, which refuses to run prod without --confirm-prod.
const requestRun = (p, quick = null) => {
  if (p.tier !== 'prod') return doRun(p, false, quick);
  const input = h('input', { type: 'text', id: 'prod-confirm', autocomplete: 'off', spellcheck: 'false', placeholder: 'PROD' });
  const go = h('button', { class: 'primary', disabled: true, onClick: () => { closeDialog(); doRun(p, true, quick); } }, 'Run on production');
  input.addEventListener('input', () => { go.disabled = input.value !== 'PROD'; });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!go.disabled) go.click(); } });
  showDialog([
    h('h2', {}, `${quick ? `Quick test (${state.info.QUICK_TESTS[quick].toLowerCase()}) of` : 'Run'} "${p.name}" on PRODUCTION?`),
    h('p', {}, 'Real calls, real numbers, real cost, real visibility.'),
    h('p', { class: 'muted small' }, p.noProdCap ? 'Prod caps are lifted for this profile.' : 'Capped at 30 per category and 5m per call.'),
    h('label', { for: 'prod-confirm' }, 'Type PROD in capitals to continue'),
    input,
    h('div', { class: 'actions' }, h('button', { onClick: closeDialog }, 'Cancel'), go),
  ]);
  input.focus();
};

const doRun = async (p, confirmProd, quick = null) => {
  try {
    // stay on the profile page: the spinner shows it's running, and runs can be
    // started in parallel. Click a history row to follow the log.
    await api.startRun({ profileId: p.id, confirmProd, quick });
    await reload(false);
    selectProfile(p.id);
  } catch (e) {
    const msg = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    showDialog([h('h2', {}, 'Could not start the run'), h('p', {}, msg),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onClick: closeDialog }, 'OK'))]);
  }
};

// --------------------------------------------------------- navigation ----

const selectProfile = (id) => {
  state.selectedProfileId = id;
  state.view = 'profile';
  renderSidebar();
  renderMain();
};

// --------------------------------------------------------- export / import

const errMsg = (e) => String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const okDialog = (title, ...body) => showDialog([h('h2', {}, title), ...body,
  h('div', { class: 'actions' }, h('button', { class: 'primary', onClick: closeDialog }, 'OK'))]);

const requestExport = () => {
  if (!state.profiles.length) { okDialog('Nothing to export', h('p', {}, 'There are no profiles yet.')); return; }
  const withCreds = h('input', { type: 'checkbox', id: 'export-creds' });
  const pass = h('input', { type: 'password', id: 'export-pass', autocomplete: 'off', placeholder: 'Passphrase (8+ characters)' });
  const pass2 = h('input', { type: 'password', id: 'export-pass2', autocomplete: 'off', placeholder: 'Repeat the passphrase' });
  const passBox = h('div', { class: 'mt-12' },
    pass, h('div', { class: 'mt-12' }, pass2),
    h('div', { class: 'hint' }, 'Account SIDs, Auth Tokens and Video API keys are encrypted with this passphrase. It cannot be recovered: without it the credentials in the file are lost (the profiles still import).'));
  const errors = h('ul', { class: 'errors', role: 'alert' });
  const go = h('button', { class: 'primary' }, 'Export');
  const sync = () => {
    passBox.style.display = withCreds.checked ? '' : 'none';
    errors.replaceChildren();
  };
  withCreds.addEventListener('change', sync);
  sync();
  go.addEventListener('click', async () => {
    const includeCredentials = withCreds.checked;
    if (includeCredentials && pass.value !== pass2.value) { errors.replaceChildren(h('li', {}, 'The passphrases do not match.')); return; }
    go.disabled = true;
    try {
      const res = await api.exportProfiles({ includeCredentials, passphrase: includeCredentials ? pass.value : null });
      if (!res) { go.disabled = false; return; } // save dialog cancelled
      okDialog('Profiles exported',
        h('p', {}, `${res.profiles} profile${res.profiles === 1 ? '' : 's'} saved to:`),
        h('p', { class: 'mono small' }, res.path),
        h('p', { class: 'muted' }, includeCredentials
          ? `Credentials for ${res.credentials} profile${res.credentials === 1 ? '' : 's'} are included, encrypted. Keep the passphrase safe.`
          : 'No credentials are in this file. Re-enter them on the other machine, or export again with credentials included.'));
    } catch (e) {
      go.disabled = false;
      errors.replaceChildren(h('li', {}, errMsg(e)));
    }
  });
  showDialog([
    h('h2', {}, 'Export profiles'),
    h('p', { class: 'muted' }, `All ${state.profiles.length} profile${state.profiles.length === 1 ? '' : 's'}: environments, regions, counts and options. Run history is not included.`),
    h('label', { class: 'check mt-12' }, withCreds, 'Include credentials (encrypted)'),
    passBox, errors,
    h('div', { class: 'actions' }, h('button', { onClick: closeDialog }, 'Cancel'), go),
  ]);
};

const requestImport = async () => {
  let info;
  try {
    info = await api.inspectImport();
  } catch (e) {
    okDialog('Could not read the file', h('p', {}, errMsg(e)));
    return;
  }
  if (!info) return; // open dialog cancelled
  const pass = h('input', { type: 'password', id: 'import-pass', autocomplete: 'off', placeholder: 'Passphrase' });
  const errors = h('ul', { class: 'errors', role: 'alert' });
  const go = h('button', { class: 'primary' }, 'Import');
  const cancel = h('button', { onClick: () => { api.cancelImport(); closeDialog(); } }, 'Cancel');
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const res = await api.importProfiles({ passphrase: pass.value });
      await reload();
      if (res.imported.length) selectProfile(res.imported[0].id);
      const n = res.imported.length;
      okDialog(n ? `Imported ${n} profile${n === 1 ? '' : 's'}` : 'Nothing imported',
        res.credentialsRestored ? h('p', {}, `Credentials restored for ${res.credentialsRestored} profile${res.credentialsRestored === 1 ? '' : 's'}.`)
          : n ? h('p', { class: 'muted' }, 'No credentials were restored. Open each profile and enter them before running.') : null,
        res.warnings.length ? h('ul', { class: 'errors' }, res.warnings.map((w) => h('li', {}, w))) : null,
        res.skipped.length ? h('div', {}, h('p', { class: 'muted' }, `Skipped ${res.skipped.length}:`),
          h('ul', { class: 'small' }, res.skipped.map((s) => h('li', {}, `${s.name}: ${s.reason}`)))) : null);
    } catch (e) {
      go.disabled = false;
      errors.replaceChildren(h('li', {}, errMsg(e)));
    }
  });
  const d = showDialog([
    h('h2', {}, 'Import profiles'),
    h('p', { class: 'muted' }, `${info.profiles.length} profile${info.profiles.length === 1 ? '' : 's'} in the file${info.exportedAt ? ` (exported ${fmtTime(info.exportedAt)})` : ''}. Profiles that already exist here are skipped, never overwritten.`),
    h('ul', { class: 'run-all-list' }, info.profiles.map((p) => h('li', {}, p.name, p.tier ? h('span', { class: `badge ${p.tier} tag` }, p.tier) : null))),
    info.hasCredentials ? h('div', { class: 'mt-12' }, h('label', { for: 'import-pass' }, 'Passphrase'), pass,
      h('div', { class: 'hint' }, 'This file includes encrypted credentials. Leave blank to import the profiles only.')) : null,
    errors,
    h('div', { class: 'actions' }, cancel, go),
  ]);
  d.addEventListener('cancel', () => api.cancelImport(), { once: true }); // Esc
};

const openRun = async (id) => {
  const { log } = await api.getRun(id);
  state.viewRunId = id;
  state.liveLog = log;
  state.view = 'run';
  renderMain();
};

const reload = async (rerender = true) => {
  [state.profiles, state.runs] = await Promise.all([api.listProfiles(), api.listRuns()]);
  state.checked = new Set([...state.checked].filter((id) => state.profiles.some((p) => p.id === id)));
  renderSidebar();
  if (rerender && state.view !== 'edit' && state.view !== 'run') renderMain();
};

api.onRunLog(({ runId, chunk }) => {
  if (state.view !== 'run' || state.viewRunId !== runId) return;
  state.liveLog += chunk;
  const log = $('#log');
  if (!log) return;
  const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
  log.textContent = state.liveLog;
  if (stick) log.scrollTop = log.scrollHeight;
});

api.onRunProgress((p) => {
  state.progress[p.runId] = p;
  paintProgress(p.runId);
  renderSidebar();
});

api.onRunUpdate(async (run) => {
  if (run.status !== 'running') delete state.progress[run.id];
  await reload(false);
  // refresh header/status of whichever view is showing, but never clobber an open edit form
  if (state.view === 'run' && state.viewRunId === run.id) {
    const log = $('#log');
    const scroll = log ? log.scrollTop : 0;
    renderMain();
    if ($('#log')) $('#log').scrollTop = scroll;
  } else if (state.view === 'profile') renderMain();
});

$('#new-profile').addEventListener('click', () => startEdit(null));
$('#run-all').addEventListener('click', requestRunAll);

(async () => {
  state.info = await api.info();
  state.checked = loadChecked();
  await reload();
  if (state.profiles.length) selectProfile(state.profiles[0].id);
$('#export-profiles').addEventListener('click', requestExport);
$('#import-profiles').addEventListener('click', requestImport);
})();

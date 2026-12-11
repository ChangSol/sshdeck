'use strict';
/* global api, Terminal, FitAddon */

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const errMsg = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');

let toastTimer = 0;
function toast(text, isError = false) {
  const t = $('#toast');
  t.textContent = text;
  t.className = isError ? 'error' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 3500);
}
const fail = (e) => toast(errMsg(e), true);

let idSeq = 0;
const newId = () => `${Date.now().toString(36)}-${(idSeq++).toString(36)}`;

// 화면 설정(패널 열림 여부 등)은 이 Mac 에만 기억한다. 비밀값이나 세션 정보는 여기에 두지 않는다.
const pref = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(`pref:${key}`)) ?? fallback; } catch { return fallback; }
};
const setPref = (key, value) => {
  try { localStorage.setItem(`pref:${key}`, JSON.stringify(value)); } catch {}
};

// ---------- state ----------
const S = {
  sessions: [], folders: [], snippets: [], tabs: [], activeTab: null, panes: new Map(),
  collapsed: new Set(), filter: '', sftpOpen: false, follow: pref('follow', true) !== false,
  fontSize: 13,
};
const FONT_SIZE = { min: 9, max: 24, base: 13 };
const clampFont = (n) => Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, Math.round(Number(n) || FONT_SIZE.base)));
S.fontSize = clampFont(pref('fontSize', FONT_SIZE.base));
const sessionById = (id) => S.sessions.find((s) => s.id === id);
const tabById = (id) => S.tabs.find((t) => t.id === id);
const curTab = () => tabById(S.activeTab);
const activePane = () => S.panes.get(curTab()?.active);

function paneIds(node, out = []) {
  if (!node) return out;
  if (node.type === 'pane') out.push(node.id);
  else { paneIds(node.a, out); paneIds(node.b, out); }
  return out;
}
const tabPanes = (tab) => paneIds(tab?.root).map((id) => S.panes.get(id)).filter(Boolean);

function applyState(state) {
  S.sessions = state.sessions;
  S.folders = state.folders;
  S.snippets = state.snippets || [];
  renderTree();
  renderSnippets();
}

// ---------- context menu ----------
function closeMenu() {
  document.querySelectorAll('.ctx').forEach((m) => m.remove());
}
function menu(e, items) {
  e.preventDefault();
  e.stopPropagation();
  closeMenu();
  const m = h('div', { class: 'ctx' }, items.filter(Boolean).map((it) => (it === '-'
    ? h('div', { class: 'sep' })
    : h('div', { class: `item${it.danger ? ' danger' : ''}`, onclick: () => { closeMenu(); it.run(); } }, it.label))));
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4))}px`;
}
document.addEventListener('mousedown', (e) => { if (!e.target.closest('.ctx')) closeMenu(); }, true);
window.addEventListener('blur', closeMenu);

// ---------- text prompt dialog (로컬 입력과 메인 프로세스 요청이 함께 쓴다) ----------
let promptChain = Promise.resolve();
function askText({ title, value = '', secret = false }) {
  const run = () => new Promise((resolve) => {
    const dlg = $('#promptDlg');
    const input = $('#promptInput');
    let result = null;
    $('#promptTitle').textContent = title;
    input.type = secret ? 'password' : 'text';
    input.value = value;
    $('#promptForm').onsubmit = (e) => { e.preventDefault(); result = input.value; dlg.close(); };
    $('#promptCancel').onclick = () => dlg.close();
    dlg.onclose = () => { input.value = ''; resolve(result); focusActive(); };
    dlg.showModal();
    input.select();
  });
  const p = promptChain.then(run);
  promptChain = p.catch(() => {});
  return p;
}
api.on('ui:error', (text) => toast(text, true));
api.on('ui:prompt', async ({ id, text, secret }) => {
  api.promptReply(id, await askText({ title: text, secret }));
});

// ---------- session tree ----------
const parentOf = (f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
const sessionsIn = (folder) => S.sessions.filter((s) => (s.folder || '') === folder || (s.folder || '').startsWith(`${folder}/`));

function renderTree() {
  const q = S.filter.trim().toLowerCase();
  const match = (s) => !q || s.name.toLowerCase().includes(q) || s.host.toLowerCase().includes(q);
  const live = new Set([...S.panes.values()].filter((p) => p.state === 'ready').map((p) => p.sessionId));
  const pad = (depth) => `padding-left:${8 + depth * 14}px`;

  const build = (folder, depth) => {
    const out = [];
    for (const f of S.folders.filter((x) => parentOf(x) === folder)) {
      const kids = build(f, depth + 1);
      if (q && !kids.length) continue;
      const open = q || !S.collapsed.has(f);
      out.push(h('div', {
        class: 'node folder', style: pad(depth),
        onclick: () => { if (S.collapsed.has(f)) S.collapsed.delete(f); else S.collapsed.add(f); renderTree(); },
        oncontextmenu: (e) => folderMenu(e, f),
      }, h('span', { class: 'caret' }, open ? '▾' : '▸'), h('span', { class: 'label' }, f.split('/').pop())));
      if (open) out.push(...kids);
    }
    const here = S.sessions.filter((s) => (s.folder || '') === folder && match(s)).sort((a, b) => a.name.localeCompare(b.name));
    for (const s of here) {
      out.push(h('div', {
        class: `node session${live.has(s.id) ? ' live' : ''}`, style: pad(depth), 'data-id': s.id,
        title: `${s.user}@${s.host}:${s.port}${s.jumpId ? `  (점프: ${sessionById(s.jumpId)?.name || '?'})` : ''}${s.steps?.length ? `  (자동 입력 ${s.steps.length}단계)` : ''}`,
        ondblclick: () => openTab([s.id]),
        oncontextmenu: (e) => sessionMenu(e, s),
      }, h('span', { class: 'dot' }), h('span', { class: 'label' }, s.name), s.name !== s.host && h('span', { class: 'sub' }, s.host)));
    }
    return out;
  };

  const nodes = build('', 0);
  $('#tree').replaceChildren(...(nodes.length ? nodes : [h('div', { class: 'tree-empty' },
    q ? '검색 결과가 없습니다.' : '세션이 없습니다. 위의 "+ 세션"으로 추가하거나 아래에서 ~/.ssh/config 를 가져오세요.')]));
}

function sessionMenu(e, s) {
  menu(e, [
    { label: '새 탭에서 열기', run: () => openTab([s.id]) },
    { label: '오른쪽에 분할로 열기', run: () => splitPane('row', s.id) },
    { label: '아래에 분할로 열기', run: () => splitPane('col', s.id) },
    '-',
    { label: '편집', run: () => editSession(s) },
    { label: '복제', run: () => api.store.duplicateSession(s.id).then(applyState, fail) },
    { label: '삭제', danger: true, run: () => api.store.deleteSession(s.id).then(applyState, fail) },
  ]);
}

function folderMenu(e, f) {
  const inside = sessionsIn(f);
  menu(e, [
    inside.length > 0 && { label: `전체를 한 탭에 분할로 열기 (${inside.length}개)`, run: () => openTab(inside.map((s) => s.id)) },
    inside.length > 0 && '-',
    { label: '여기에 새 세션', run: () => editSession(null, { folder: f }) },
    { label: '하위 폴더 만들기', run: () => newFolder(f) },
    '-',
    { label: '폴더 삭제', danger: true, run: () => api.store.deleteFolder(f).then(applyState, fail) },
  ]);
}

async function newFolder(parent = '') {
  const name = await askText({ title: parent ? `"${parent}" 아래 새 폴더 이름` : '새 폴더 이름' });
  if (!name?.trim()) return;
  api.store.addFolder(parent ? `${parent}/${name}` : name).then(applyState, fail);
}

// ---------- 자주 쓰는 명령 ----------
function renderSnippets() {
  const nodes = S.snippets.map((sn) => h('div', {
    class: 'node snippet', title: sn.command,
    onclick: () => runSnippet(sn),
    oncontextmenu: (e) => menu(e, [
      { label: '터미널에 넣기', run: () => runSnippet(sn) },
      '-',
      { label: '편집', run: () => editSnippet(sn) },
      { label: '삭제', danger: true, run: () => api.store.deleteSnippet(sn.id).then(applyState, fail) },
    ]),
  }, h('span', { class: 'label' }, sn.name)));
  $('#snippets').replaceChildren(...(nodes.length ? nodes : [h('div', { class: 'snip-empty' }, '"+ 명령"으로 자주 쓰는 명령을 저장하세요.')]));
}

const shellQuote = (p) => (/^[\w./@:+-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

// 서버가 준 파일 이름에 제어 문자(Ctrl+C, 줄바꿈 등)가 있으면 터미널에 넣는 순간 따옴표를 벗어나 명령으로 실행될 수 있다.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

// 현재 터미널에 명령을 넣는다. 실행(Enter)은 사용자가 직접 한다.
function runSnippet(sn) {
  const pane = activePane();
  if (pane?.state !== 'ready') return toast('연결된 터미널이 없습니다', true);
  const here = S.sftpOpen && F.paneId === pane.id;
  let cmd = sn.command;
  if (cmd.includes('{file}')) {
    const names = here ? [...F.sel] : [];
    if (!names.length) return toast('SFTP 패널에서 파일을 먼저 선택하세요 ({file} 자리에 들어갑니다)', true);
    if (names.some((n) => CONTROL_CHARS.test(n))) return toast('고른 파일 이름에 제어 문자가 들어 있어 명령에 넣지 않았습니다', true);
    cmd = cmd.replaceAll('{file}', names.map((n) => shellQuote(joinRemote(F.path, n))).join(' '));
  }
  if (cmd.includes('{dir}')) {
    const dir = (here && F.path) || pane.termCwd;
    if (!dir) return toast('SFTP 패널을 열어 폴더를 정하세요 ({dir} 자리에 들어갑니다)', true);
    if (CONTROL_CHARS.test(dir)) return toast('폴더 경로에 제어 문자가 들어 있어 명령에 넣지 않았습니다', true);
    cmd = cmd.replaceAll('{dir}', shellQuote(dir));
  }
  if (CONTROL_CHARS.test(cmd)) return toast('명령에 제어 문자가 들어 있어 넣지 않았습니다', true);
  pane.term.paste(cmd);
  focusActive();
}

let editingSnippet = null;
function editSnippet(sn) {
  editingSnippet = sn?.id || null;
  const form = $('#snippetForm');
  $('#snippetDlgTitle').textContent = sn ? `명령 편집: ${sn.name}` : '새 명령';
  $('#snippetErr').textContent = '';
  form.reset();
  form.elements.name.value = sn?.name || '';
  form.elements.command.value = sn?.command || '';
  $('#snippetDlg').showModal();
  form.elements[sn ? 'command' : 'name'].focus();
}
$('#btnNewSnippet').onclick = () => editSnippet(null);
$('#snippetCancel').onclick = () => $('#snippetDlg').close();
$('#snippetDlg').addEventListener('close', () => focusActive());
$('#snippetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    applyState(await api.store.saveSnippet({ id: editingSnippet, name: f.name.value, command: f.command.value }));
    $('#snippetDlg').close();
  } catch (err) {
    $('#snippetErr').textContent = errMsg(err);
  }
});

// ---------- session dialog ----------
let editingId = null;
let editingSession = null;
function editSession(s, defaults = {}) {
  editingSession = s;
  const form = $('#sessionForm');
  const v = s || { port: 22, auth: 'password', ...defaults };
  editingId = s?.id || null;
  $('#sessionDlgTitle').textContent = s ? `세션 편집: ${s.name}` : '새 세션';
  $('#sessionErr').textContent = '';
  form.reset();
  for (const k of ['name', 'folder', 'host', 'port', 'user', 'auth', 'keyPath']) form.elements[k].value = v[k] ?? '';
  form.elements.password.placeholder = s?.hasPassword ? '저장됨 (바꿀 때만 입력)' : '';
  form.elements.passphrase.placeholder = s?.hasPassphrase ? '저장됨 (바꿀 때만 입력)' : '';
  $('#folderList').replaceChildren(...S.folders.map((f) => h('option', { value: f })));
  form.elements.jumpId.replaceChildren(
    h('option', { value: '' }, '없음 (직접 접속)'),
    ...S.sessions.filter((x) => x.id !== editingId).map((x) => h('option', { value: x.id }, `${x.folder ? `${x.folder}/` : ''}${x.name}  (${x.host})`)),
  );
  form.elements.jumpId.value = v.jumpId || '';
  form.elements.legacy.checked = !!v.legacy;
  $('#stepList').replaceChildren(...(v.steps || []).map(stepRow));
  syncAuthFields();
  $('#sessionDlg').showModal();
  form.elements[s ? 'name' : 'host'].focus();
}
// 자동 입력 단계 한 줄. 저장된 비밀값은 화면으로 오지 않으므로, 비워 두면 기존 값을 유지한다.
function stepRow(step = {}) {
  const wait = h('input', { class: 'step-wait', placeholder: '기다릴 문구 (선택)', spellcheck: 'false', title: '적으면 화면 마지막 줄에 이 문구가 나올 때만 보냅니다. 비우면 알아서 때를 맞춥니다.' });
  const send = h('input', { class: 'step-send', spellcheck: 'false' });
  const masked = h('input', { class: 'step-masked', type: 'checkbox' });
  const row = h('div', { class: 'step', 'data-id': step.id },
    send, wait, h('label', { class: 'check', title: '비밀번호처럼 숨길 값. 암호화해 저장하고, 서버가 입력을 요청할 때만 보냅니다.' }, masked, '비밀값'),
    h('button', { type: 'button', class: 'x', title: '단계 삭제', onclick: () => row.remove() }, '×'));
  const sync = () => {
    send.type = masked.checked ? 'password' : 'text';
    send.placeholder = masked.checked ? (step.masked && step.hasValue ? '저장됨 (바꿀 때만 입력)' : '비밀번호') : '보낼 내용 (예: sudo su -)';
  };
  wait.value = step.wait || '';
  send.value = step.masked ? '' : step.send || '';
  masked.checked = !!step.masked;
  masked.addEventListener('change', sync);
  sync();
  return row;
}
$('#stepAdd').onclick = () => {
  const row = stepRow();
  $('#stepList').append(row);
  $('.step-send', row).focus();
};

function syncAuthFields() {
  const auth = $('#sessionForm').elements.auth.value;
  document.querySelectorAll('#sessionForm [data-auth]').forEach((el) => {
    el.hidden = el.dataset.auth !== auth || (!!el.dataset.need && !editingSession?.[el.dataset.need]);
  });
}
$('#sessionForm').elements.auth.addEventListener('change', syncAuthFields);
$('#sessionCancel').onclick = () => $('#sessionDlg').close();
$('#pickKey').onclick = async () => {
  const p = await api.store.pickKey();
  if (p) $('#sessionForm').elements.keyPath.value = p;
};
$('#sessionForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const input = { id: editingId };
  for (const k of ['name', 'folder', 'host', 'port', 'user', 'auth', 'keyPath', 'password', 'passphrase', 'jumpId']) input[k] = f[k].value;
  input.legacy = f.legacy.checked;
  input.clearPassword = f.clearPassword.checked;
  input.clearPassphrase = f.clearPassphrase.checked;
  input.steps = [...document.querySelectorAll('#stepList .step')].map((row) => ({
    id: row.dataset.id,
    wait: $('.step-wait', row).value,
    send: $('.step-send', row).value,
    masked: $('.step-masked', row).checked,
  }));
  try {
    applyState(await api.store.saveSession(input));
    $('#sessionDlg').close();
  } catch (err) {
    $('#sessionErr').textContent = errMsg(err);
  }
});

// macOS 식 줄 편집 단축키를 셸(readline, zsh)이 알아듣는 키로 바꾼다.
// xterm 은 Cmd 조합을 서버로 보내지 않으므로, 여기서 바꿔 주지 않으면 아무 일도 일어나지 않는다.
const EDIT_KEYS = {
  'meta+ArrowLeft': '\x01', // 줄 맨 앞 (Ctrl+A)
  'meta+ArrowRight': '\x05', // 줄 맨 끝 (Ctrl+E)
  'meta+Backspace': '\x15', // 커서 앞 전부 지우기 (Ctrl+U)
  'meta+Delete': '\x0b', // 커서 뒤 전부 지우기 (Ctrl+K)
  'alt+ArrowLeft': '\x1bb', // 한 단어 앞으로
  'alt+ArrowRight': '\x1bf', // 한 단어 뒤로
  'alt+Backspace': '\x1b\x7f', // 앞 단어 지우기
  'alt+Delete': '\x1bd', // 뒤 단어 지우기
};
function editKey(e) {
  if (e.ctrlKey || e.shiftKey || e.metaKey === e.altKey) return null;
  return EDIT_KEYS[`${e.metaKey ? 'meta' : 'alt'}+${e.key}`] || null;
}

// ---------- panes ----------
function createPane(sessionId) {
  const s = sessionById(sessionId);
  const id = newId();
  const termEl = h('div', { class: 'term' });
  const stateEl = h('span', { class: 'pane-state' });
  const el = h('div', { class: 'pane', onmousedown: () => setActivePane(id) },
    h('div', { class: 'pane-head' },
      h('span', { class: 'pane-title' }, `${s.name}  -  ${s.user}@${s.host}`),
      stateEl,
      h('button', { class: 'x', title: '닫기 (Cmd+W)', onmousedown: (e) => e.stopPropagation(), onclick: () => closePane(id) }, '×')),
    termEl);
  const term = new Terminal({
    fontFamily: 'Menlo, Monaco, "Apple SD Gothic Neo", monospace',
    fontSize: S.fontSize,
    cursorBlink: true,
    scrollback: 10000,
    macOptionIsMeta: true,
    theme: { background: '#1b1c1f', foreground: '#d7d9de', cursor: '#d7d9de', selectionBackground: '#3b5b96' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  const pane = { id, sessionId, name: s.name, el, termEl, stateEl, term, fit, state: 'new', opened: false, cwd: '', termCwd: '', cwdTimer: 0, copyTimer: 0, log: [], tab: null, raf: 0 };
  term.attachCustomKeyEventHandler((e) => {
    const seq = editKey(e);
    if (!seq) return true;
    if (e.type === 'keydown') { e.preventDefault(); onInput(pane, seq); }
    return false;
  });
  term.onData((d) => onInput(pane, d));
  term.onBinary((d) => onInput(pane, d, true));
  // 범위를 선택하면 바로 클립보드에 복사한다. 끌어서 고르는 동안에는 여러 번 바뀌므로 멈춘 뒤 한 번만 복사한다.
  term.onSelectionChange(() => {
    clearTimeout(pane.copyTimer);
    pane.copyTimer = setTimeout(() => {
      const text = S.panes.has(id) && term.hasSelection() ? term.getSelection() : '';
      if (text) api.clip.write(text);
    }, 150);
  });
  term.onResize(({ cols, rows }) => { if (pane.state === 'ready') api.ssh.resize(id, cols, rows); });
  // 동시 입력 중 줄바꿈이 든 내용을 붙여넣으면 모든 창에서 바로 실행되므로 먼저 확인받는다.
  termEl.addEventListener('paste', async (e) => {
    const tab = tabById(pane.tab);
    const count = tab?.broadcast ? tabPanes(tab).filter((p) => p.state === 'ready').length : 1;
    const text = e.clipboardData?.getData('text/plain') || '';
    if (count < 2 || !/[\r\n]/.test(text)) return;
    e.preventDefault();
    e.stopPropagation();
    const lines = text.split(/\r\n|\r|\n/).filter((l) => l.length).length;
    const ok = await api.confirm(`동시 입력이 켜져 있습니다. ${count}개 창에 ${lines}줄을 붙여넣을까요?`,
      '줄바꿈이 들어 있어, 셸 설정에 따라 붙여넣는 즉시 모든 창에서 실행될 수 있습니다.', '붙여넣기');
    if (ok && S.panes.has(pane.id)) pane.term.paste(text);
    focusActive();
  }, true);
  pane.ro = new ResizeObserver(() => scheduleFit(pane));
  pane.ro.observe(termEl);
  S.panes.set(id, pane);
  return pane;
}

// 터미널은 화면에 보일 때 처음 열고, 그때 접속을 시작한다 (크기를 알아야 하므로).
function scheduleFit(pane) {
  if (pane.raf) return;
  pane.raf = requestAnimationFrame(() => {
    pane.raf = 0;
    if (!S.panes.has(pane.id) || !pane.termEl.offsetParent) return;
    if (!pane.opened) {
      pane.opened = true;
      pane.term.open(pane.termEl);
      pane.term.textarea?.addEventListener('focus', () => setActivePane(pane.id));
      pane.fit.fit();
      connect(pane);
      if (activePane() === pane) pane.term.focus();
    } else {
      pane.fit.fit();
    }
  });
}

function setPaneState(pane, state) {
  pane.state = state;
  pane.stateEl.className = `pane-state ${state}`;
  pane.stateEl.textContent = { connecting: '연결 중', closed: '연결 끊김', ready: '' }[state] ?? '';
  renderTree();
  if (activePane() === pane) sftpSync(true);
}

async function connect(pane) {
  setPaneState(pane, 'connecting');
  try {
    await api.ssh.connect({ paneId: pane.id, sessionId: pane.sessionId, cols: pane.term.cols, rows: pane.term.rows });
    if (!S.panes.has(pane.id)) return;
    setPaneState(pane, 'ready');
    // 접속하는 동안 창 크기가 바뀌었을 수 있으므로 현재 크기를 다시 알린다.
    api.ssh.resize(pane.id, pane.term.cols, pane.term.rows);
  } catch (e) {
    if (!S.panes.has(pane.id)) return;
    pane.term.writeln(`\r\n\x1b[31m[연결 실패] ${errMsg(e)}\x1b[0m`);
    pane.term.writeln('\x1b[90mEnter 키를 누르면 다시 접속합니다.\x1b[0m');
    setPaneState(pane, 'closed');
  }
}

function onInput(pane, data, binary = false) {
  if (pane.state === 'closed') {
    if (data === '\r') { pane.term.reset(); connect(pane); }
    return;
  }
  const tab = tabById(pane.tab);
  const targets = tab?.broadcast ? tabPanes(tab) : [pane];
  for (const t of targets) {
    if (t.state !== 'ready') continue;
    api.ssh.input(t.id, data, binary);
    if (!binary && data.includes('\r')) askTermCwd(t, 400);
  }
}

api.on('term:data', (paneId, data) => S.panes.get(paneId)?.term.write(data));
api.on('term:status', (paneId, text) => S.panes.get(paneId)?.term.writeln(`\x1b[90m${text}\x1b[0m`));
api.on('term:closed', (paneId) => {
  const pane = S.panes.get(paneId);
  if (!pane) return;
  pane.term.writeln('\r\n\x1b[33m[연결 종료]\x1b[0m \x1b[90mEnter 키를 누르면 다시 접속합니다.\x1b[0m');
  setPaneState(pane, 'closed');
});

function setActivePane(id) {
  const pane = S.panes.get(id);
  const tab = tabById(pane?.tab);
  if (!tab || tab.active === id) return;
  tab.active = id;
  markActive();
  sftpSync();
}
function markActive() {
  const tab = curTab();
  for (const p of S.panes.values()) p.el.classList.toggle('active', !!tab && p.tab === tab.id && tab.active === p.id && paneIds(tab.root).length > 1);
}
function focusActive() {
  const p = activePane();
  if (p?.opened && !document.querySelector('dialog[open]')) p.term.focus();
}

// ---------- tabs and split layout ----------
// ids 를 번갈아 좌우/상하로 나눠 균등한 타일 배치를 만든다.
function tile(ids, dir) {
  if (ids.length === 1) return { type: 'pane', id: ids[0] };
  const m = Math.ceil(ids.length / 2);
  const next = dir === 'row' ? 'col' : 'row';
  return { type: 'split', dir, ratio: m / ids.length, a: tile(ids.slice(0, m), next), b: tile(ids.slice(m), next) };
}

function layout(tab) {
  const build = (node) => {
    if (node.type === 'pane') return S.panes.get(node.id).el;
    const ca = h('div', { class: 'cell' }, build(node.a));
    const cb = h('div', { class: 'cell' }, build(node.b));
    const apply = () => {
      ca.style.flex = `${node.ratio} 1 0px`;
      cb.style.flex = `${1 - node.ratio} 1 0px`;
    };
    apply();
    const gutter = h('div', { class: 'gutter' });
    const box = h('div', { class: `split ${node.dir}` }, ca, gutter, cb);
    gutter.addEventListener('mousedown', (e) => {
      e.preventDefault();
      drag((ev) => {
        const r = box.getBoundingClientRect();
        const v = node.dir === 'row' ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
        node.ratio = Math.min(0.9, Math.max(0.1, v));
        apply();
      }, node.dir === 'row' ? 'col-resize' : 'row-resize');
    });
    return box;
  };
  tab.el.replaceChildren(build(tab.root));
  tab.el.classList.toggle('broadcast', !!tab.broadcast);
  markActive();
}

function drag(onMove, cursor, onEnd) {
  document.body.classList.add('dragging');
  document.body.style.cursor = cursor;
  const up = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', up);
    document.body.classList.remove('dragging');
    document.body.style.cursor = '';
    onEnd?.();
    focusActive();
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', up);
}

function openTab(sessionIds) {
  const ids = sessionIds.filter(sessionById);
  if (!ids.length) return;
  const panes = ids.map(createPane);
  const tab = { id: newId(), root: tile(panes.map((p) => p.id), 'row'), active: panes[0].id, broadcast: false, el: h('div', { class: 'tabview' }) };
  for (const p of panes) p.tab = tab.id;
  S.tabs.push(tab);
  $('#workspace').append(tab.el);
  layout(tab);
  activateTab(tab.id);
}

function activateTab(id) {
  S.activeTab = id;
  for (const t of S.tabs) t.el.classList.toggle('active', t.id === id);
  renderTabs();
  markActive();
  sftpSync();
  requestAnimationFrame(focusActive);
}

function renderTabs() {
  $('#empty').hidden = S.tabs.length > 0;
  $('#tabs').replaceChildren(...S.tabs.map((t) => {
    const panes = tabPanes(t);
    const first = panes[0]?.name || '';
    return h('div', { class: `tab${t.id === S.activeTab ? ' active' : ''}`, onmousedown: () => activateTab(t.id), title: panes.map((p) => p.name).join(', ') },
      h('span', { class: 't' }, first),
      panes.length > 1 && h('span', { class: 'n' }, String(panes.length)),
      h('button', { class: 'x', title: '탭 닫기', onmousedown: (e) => e.stopPropagation(), onclick: () => closeTab(t.id) }, '×'));
  }));
  const tab = curTab();
  for (const id of ['btnSplitRow', 'btnSplitCol', 'btnBroadcast']) $(`#${id}`).disabled = !tab;
  $('#btnBroadcast').className = tab?.broadcast ? 'on warn' : '';
  $('#btnBroadcast').textContent = tab?.broadcast ? '동시 입력 켜짐' : '동시 입력';
  $('#btnSftp').className = S.sftpOpen ? 'on' : '';
}

function splitPane(dir, sessionId) {
  const tab = curTab();
  const sid = sessionId || activePane()?.sessionId;
  if (!sid || !sessionById(sid)) return;
  if (!tab) { openTab([sid]); return; }
  const pane = createPane(sid);
  pane.tab = tab.id;
  const target = tab.active;
  const walk = (n) => {
    if (n.type === 'pane') return n.id === target ? { type: 'split', dir, ratio: 0.5, a: n, b: { type: 'pane', id: pane.id } } : n;
    n.a = walk(n.a);
    n.b = walk(n.b);
    return n;
  };
  tab.root = walk(tab.root);
  tab.active = pane.id;
  layout(tab);
  renderTabs();
  sftpSync();
  requestAnimationFrame(focusActive);
}

function closePane(id) {
  const pane = S.panes.get(id);
  if (!pane) return;
  const tab = tabById(pane.tab);
  api.ssh.close(id);
  clearTimeout(pane.copyTimer);
  clearTimeout(pane.cwdTimer);
  pane.ro.disconnect();
  pane.term.dispose();
  pane.el.remove();
  S.panes.delete(id);
  if (tab) {
    const walk = (n) => {
      if (n.type === 'pane') return n.id === id ? null : n;
      const a = walk(n.a);
      const b = walk(n.b);
      if (!a) return b;
      if (!b) return a;
      n.a = a;
      n.b = b;
      return n;
    };
    tab.root = walk(tab.root);
    if (!tab.root) {
      const idx = S.tabs.indexOf(tab);
      S.tabs.splice(idx, 1);
      tab.el.remove();
      if (S.activeTab === tab.id) S.activeTab = (S.tabs[idx] || S.tabs[idx - 1])?.id || null;
    } else {
      if (tab.active === id) tab.active = paneIds(tab.root)[0];
      layout(tab);
    }
  }
  if (S.activeTab) activateTab(S.activeTab);
  else { renderTabs(); sftpSync(); }
  renderTree();
}

function closeTab(id) {
  for (const p of tabPanes(tabById(id))) closePane(p.id);
}

function toggleBroadcast() {
  const tab = curTab();
  if (!tab) return;
  tab.broadcast = !tab.broadcast;
  tab.el.classList.toggle('broadcast', tab.broadcast);
  renderTabs();
  focusActive();
}

// ---------- SFTP panel ----------
const F = { paneId: null, path: '', entries: [], sel: new Set(), anchor: -1, jobs: new Map(), nav: 0 };

const fmtSize = (n) => {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
};
const fmtDate = (sec) => {
  const d = new Date(sec * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const joinRemote = (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);

function sftpMessage(text, isError = false) {
  $('#sftpList').replaceChildren(h('div', { class: `sftp-msg${isError ? ' error' : ''}` }, text));
}

// ---- 터미널 따라가기: 터미널의 현재 폴더가 바뀌면 파일 목록도 그 폴더로 옮긴다 ----
// stale: 물어본 뒤 사용자가 패널에서 직접 폴더를 옮겼으면, 늦게 온 답으로 그 이동을 덮어쓰지 않는다.
function onTermCwd(pane, dir, stale = false) {
  if (!dir || dir === pane.termCwd) return;
  pane.termCwd = dir;
  if (!S.follow || stale) return;
  if (S.sftpOpen && F.paneId === pane.id) { if (dir !== F.path) sftpLoad(dir, true); } else pane.cwd = dir;
}
// 명령을 실행한 뒤(Enter) 잠깐 기다렸다가 현재 폴더를 물어본다. 터미널에는 아무것도 입력하지 않는다.
// 터미널 출력에 섞여 오는 위치 알림(OSC 7)은 믿지 않는다. 화면에 찍힌 파일 내용만으로 파일 패널을 다른 폴더로 옮길 수 있기 때문이다.
function askTermCwd(pane, delay = 0) {
  if (!S.follow || !S.sftpOpen || F.paneId !== pane.id) return;
  clearTimeout(pane.cwdTimer);
  const nav = F.nav;
  pane.cwdTimer = setTimeout(() => {
    if (S.panes.get(pane.id)?.state !== 'ready') return;
    api.ssh.cwd(pane.id).then((dir) => { if (S.panes.has(pane.id)) onTermCwd(pane, dir, F.nav !== nav); }, () => {});
  }, delay);
}
function toggleFollow() {
  S.follow = !S.follow;
  setPref('follow', S.follow);
  $('#sftpFollow').classList.toggle('on', S.follow);
  const pane = activePane();
  if (!S.follow || !pane) return;
  if (pane.termCwd && pane.termCwd !== F.path && F.paneId === pane.id) sftpLoad(pane.termCwd, true);
  askTermCwd(pane);
}

// ---- 기록: 앱이 서버에 실제로 보낸 요청을 창별로 모아 보여 준다 (메모리에만 둔다) ----
const LOG_MAX = 2000;
let logPane = null;
const logLine = ({ t, text }) => {
  const d = new Date(t);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}  ${text}`;
};
function renderLog() {
  const pane = S.panes.get(logPane);
  const body = $('#logBody');
  $('#logTitle').textContent = pane ? `기록: ${pane.name}` : '기록';
  body.textContent = pane?.log.length ? pane.log.map(logLine).join('\n') : '아직 보낸 요청이 없습니다.';
  body.scrollTop = body.scrollHeight;
}
api.on('op:log', (paneId, entry) => {
  const pane = S.panes.get(paneId);
  if (!pane) return;
  pane.log.push(entry);
  if (pane.log.length > LOG_MAX) pane.log.splice(0, pane.log.length - LOG_MAX);
  if (logPane === paneId && $('#logDlg').open) renderLog();
});
$('#sftpLog').onclick = () => {
  const pane = activePane();
  if (!pane) return toast('열린 세션이 없습니다', true);
  logPane = pane.id;
  $('#logDlg').showModal();
  renderLog(); // 창이 보인 뒤에 그려야 맨 아래(최근 기록)로 내려간다
};
$('#logClear').onclick = () => { const pane = S.panes.get(logPane); if (pane) pane.log = []; renderLog(); };
$('#logClose').onclick = () => $('#logDlg').close();
$('#logDlg').addEventListener('close', () => focusActive());

// 활성 분할 창이 바뀌면 그 창의 서버로 파일 목록을 맞춘다.
function sftpSync(force = false) {
  if (!S.sftpOpen) return;
  const pane = activePane();
  const ready = pane?.state === 'ready';
  for (const id of ['sftpUp', 'sftpRefresh', 'sftpUpload', 'sftpDownload', 'sftpMkdir', 'sftpPath']) $(`#${id}`).disabled = !ready;
  $('#sftpTarget').textContent = pane ? pane.name : '';
  if (!ready) {
    F.paneId = null;
    $('#sftpPath').value = '';
    sftpMessage(pane ? '세션이 연결되면 파일 목록이 표시됩니다.' : '세션을 열면 그 서버의 파일을 볼 수 있습니다.');
    return;
  }
  if (F.paneId !== pane.id || force) {
    if (F.paneId !== pane.id) { F.path = ''; F.entries = []; F.sel.clear(); sftpMessage('불러오는 중...'); }
    F.paneId = pane.id;
    sftpLoad(pane.cwd);
    askTermCwd(pane);
  }
}

// quiet: 터미널을 따라가다 실패한 경우(권한 없음 등)에는 알리지 않고 보던 목록을 그대로 둔다.
async function sftpLoad(dir, quiet = false) {
  const id = F.paneId;
  if (!id) return;
  if (!quiet) F.nav++;
  try {
    const r = await api.sftp.list(id, dir || '');
    if (F.paneId !== id) return;
    F.path = r.path;
    F.entries = r.entries;
    F.sel.clear();
    F.anchor = -1;
    const pane = S.panes.get(id);
    if (pane) pane.cwd = r.path;
    $('#sftpPath').value = r.path;
    renderFiles();
  } catch (e) {
    if (F.paneId !== id) return;
    $('#sftpPath').value = F.path;
    if (quiet) return;
    if (F.entries.length && dir !== F.path) fail(e);
    else sftpMessage(errMsg(e), true);
  }
}

function renderFiles() {
  if (!F.entries.length) { sftpMessage('빈 폴더입니다.'); return; }
  $('#sftpList').replaceChildren(...F.entries.map((en, i) => h('div', {
    class: `frow${en.dir ? ' d' : ''}${F.sel.has(en.name) ? ' sel' : ''}`,
    title: en.name,
    onclick: (e) => selectRow(e, i),
    ondblclick: () => (en.dir ? sftpLoad(joinRemote(F.path, en.name)) : sftpDownload([en.name])),
    oncontextmenu: (e) => {
      if (!F.sel.has(en.name)) { F.sel.clear(); F.sel.add(en.name); F.anchor = i; renderFiles(); }
      const names = [...F.sel];
      menu(e, [
        en.dir && names.length === 1 && { label: '열기', run: () => sftpLoad(joinRemote(F.path, en.name)) },
        { label: names.length > 1 ? `다운로드 (${names.length}개)` : '다운로드', run: () => sftpDownload(names) },
        names.length === 1 && { label: '이름 변경', run: () => sftpRename(en.name) },
        '-',
        { label: names.length > 1 ? `삭제 (${names.length}개)` : '삭제', danger: true, run: () => sftpRemove(names) },
      ]);
    },
  }, h('span', { class: 'fname' }, en.dir ? `${en.name}/` : en.name),
  h('span', { class: 'fsize' }, en.dir ? '' : fmtSize(en.size)),
  h('span', { class: 'fdate' }, fmtDate(en.mtime)))));
}

function selectRow(e, i) {
  const name = F.entries[i].name;
  if (e.shiftKey && F.anchor >= 0) {
    F.sel.clear();
    const [a, b] = [Math.min(F.anchor, i), Math.max(F.anchor, i)];
    for (let k = a; k <= b; k++) F.sel.add(F.entries[k].name);
  } else if (e.metaKey) {
    if (F.sel.has(name)) F.sel.delete(name); else F.sel.add(name);
    F.anchor = i;
  } else {
    F.sel.clear();
    F.sel.add(name);
    F.anchor = i;
  }
  renderFiles();
}

function sftpDownload(names) {
  if (!F.paneId) return;
  if (!names.length) { toast('다운로드할 항목을 먼저 선택하세요.'); return; }
  api.sftp.download(F.paneId, names.map((n) => joinRemote(F.path, n))).catch(fail);
}
async function sftpRename(name) {
  const next = await askText({ title: '새 이름', value: name });
  if (!next?.trim() || next === name) return;
  if (next.includes('/')) { toast('이름에 / 를 쓸 수 없습니다.', true); return; }
  api.sftp.rename(F.paneId, joinRemote(F.path, name), joinRemote(F.path, next.trim())).then(() => sftpLoad(F.path), fail);
}
function sftpRemove(names) {
  api.sftp.remove(F.paneId, names.map((n) => joinRemote(F.path, n))).then((done) => done && sftpLoad(F.path), (e) => { fail(e); sftpLoad(F.path); });
}

$('#sftpUp').onclick = () => sftpLoad(F.path.replace(/\/[^/]*\/?$/, '') || '/');
$('#sftpRefresh').onclick = () => sftpLoad(F.path);
$('#sftpFollow').onclick = toggleFollow;
$('#sftpPath').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sftpLoad(e.target.value.trim());
  e.stopPropagation();
});
$('#sftpDownload').onclick = () => sftpDownload([...F.sel]);
$('#sftpUpload').onclick = () => F.paneId && api.sftp.pickUpload(F.paneId, F.path).catch(fail);
$('#sftpMkdir').onclick = async () => {
  const name = await askText({ title: '새 폴더 이름' });
  if (!name?.trim()) return;
  if (name.includes('/')) { toast('이름에 / 를 쓸 수 없습니다.', true); return; }
  api.sftp.mkdir(F.paneId, joinRemote(F.path, name.trim())).then(() => sftpLoad(F.path), fail);
};

// Finder 에서 끌어다 놓기 -> 업로드
const sftpEl = $('#sftp');
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
let dragDepth = 0;
sftpEl.addEventListener('dragenter', (e) => { if (hasFiles(e) && F.paneId) { dragDepth++; sftpEl.classList.add('drop'); } });
sftpEl.addEventListener('dragleave', () => { if (dragDepth > 0 && --dragDepth === 0) sftpEl.classList.remove('drop'); });
sftpEl.addEventListener('drop', (e) => {
  dragDepth = 0;
  sftpEl.classList.remove('drop');
  if (!hasFiles(e) || !F.paneId) return;
  const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
  if (paths.length) api.sftp.upload(F.paneId, paths, F.path).catch(fail);
});
// 창의 다른 곳에 떨어뜨렸을 때 파일이 열리지 않게 막는다.
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.dataTransfer.dropEffect = sftpEl.contains(e.target) && F.paneId && hasFiles(e) ? 'copy' : 'none';
});
document.addEventListener('drop', (e) => e.preventDefault());

api.on('sftp:progress', (job) => {
  F.jobs.set(job.id, job);
  if (job.state !== 'run') {
    if (job.kind === 'up' && job.paneId === F.paneId) sftpLoad(F.path);
    if (job.state === 'done') setTimeout(() => { F.jobs.delete(job.id); renderJobs(); }, 5000);
  }
  renderJobs();
});
function renderJobs() {
  $('#sftpJobs').replaceChildren(...[...F.jobs.values()].reverse().map((j) => {
    const pct = j.state === 'done' ? 100 : j.total ? Math.floor((j.done / j.total) * 100) : 0;
    const kind = j.kind === 'up' ? '업로드' : '다운로드';
    const status = j.state === 'error' ? `실패: ${j.error}` : j.state === 'done' ? `완료 (파일 ${j.count}개)` : `${j.file} ${pct}%`;
    return h('div', { class: `job ${j.state}` },
      h('div', { class: 'jt' }, h('span', {}, kind), h('span', { class: 'jn' }, j.label),
        j.state === 'error' && h('button', { class: 'x', onclick: () => { F.jobs.delete(j.id); renderJobs(); } }, '×')),
      h('div', {}, status),
      h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })));
  }));
}

function toggleSftp() {
  S.sftpOpen = !S.sftpOpen;
  setPref('sftpOpen', S.sftpOpen);
  $('#sftp').hidden = !S.sftpOpen;
  $('#sftpResizer').hidden = !S.sftpOpen;
  F.paneId = null;
  renderTabs();
  sftpSync();
  focusActive();
}

// ---------- chrome: buttons, resizers, shortcuts ----------
$('#btnNewSession').onclick = () => editSession(null);
$('#btnNewFolder').onclick = () => newFolder();
$('#btnImport').onclick = async () => {
  try {
    const { result, state } = await api.store.importSshConfig();
    applyState(state);
    const lines = [`~/.ssh/config 에서 ${result.added}개를 가져왔습니다.${result.skipped ? ` (이미 있는 ${result.skipped}개는 건너뜀)` : ''}`];
    if (result.unresolved.length) lines.push(`점프 호스트를 연결하지 못함: ${result.unresolved.join(', ')}`);
    toast(lines.join('\n'));
  } catch (e) {
    fail(e);
  }
};
$('#treeFilter').addEventListener('input', (e) => { S.filter = e.target.value; renderTree(); });
$('#btnSplitRow').onclick = () => splitPane('row');
$('#btnSplitCol').onclick = () => splitPane('col');
$('#btnBroadcast').onclick = toggleBroadcast;
$('#btnSftp').onclick = toggleSftp;

function makeResizer(handle, target, fromRight, min, max) {
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    handle.classList.add('active');
    drag((ev) => {
      const r = target.getBoundingClientRect();
      const w = fromRight ? r.right - ev.clientX : ev.clientX - r.left;
      target.style.width = `${Math.min(max, Math.max(min, w))}px`;
    }, 'col-resize', () => handle.classList.remove('active'));
  });
}
makeResizer($('#sideResizer'), $('#sidebar'), false, 170, 480);
makeResizer($('#sftpResizer'), $('#sftp'), true, 260, 800);

// ---------- 단축키 ----------
// 탭 이동: 마지막에서 다음으로 가면 처음으로 돌아간다.
function cycleTab(step) {
  if (S.tabs.length < 2) return;
  const i = S.tabs.findIndex((t) => t.id === S.activeTab);
  activateTab(S.tabs[(i + step + S.tabs.length) % S.tabs.length].id);
}

// 분할 창 이동: 화면에서 그 방향에 있는 창 중 가장 가까운 창으로 간다.
function movePane(dir) {
  const tab = curTab();
  const cur = activePane();
  if (!tab || !cur) return;
  const a = cur.el.getBoundingClientRect();
  const mid = (r) => [r.left + r.width / 2, r.top + r.height / 2];
  const [ax, ay] = mid(a);
  let best = null;
  let bestDist = Infinity;
  for (const p of tabPanes(tab)) {
    if (p === cur) continue;
    const b = p.el.getBoundingClientRect();
    const inDir = { left: b.right <= a.left + 1, right: b.left >= a.right - 1, up: b.bottom <= a.top + 1, down: b.top >= a.bottom - 1 }[dir];
    if (!inDir) continue;
    const [bx, by] = mid(b);
    const dist = Math.hypot(bx - ax, by - ay);
    if (dist < bestDist) { bestDist = dist; best = p; }
  }
  if (best) { setActivePane(best.id); focusActive(); }
}

function setFontSize(n) {
  const size = clampFont(n);
  if (size === S.fontSize) return;
  S.fontSize = size;
  setPref('fontSize', size);
  for (const p of S.panes.values()) {
    p.term.options.fontSize = size;
    if (p.opened) scheduleFit(p);
  }
}

// 터미널에 커서가 있으면 터미널 내용 전체를, 입력 칸이면 그 칸의 글자를 고른다.
function selectAll() {
  const el = document.activeElement;
  const pane = [...S.panes.values()].find((p) => p.term.textarea === el);
  if (pane) pane.term.selectAll();
  else if (typeof el?.select === 'function') el.select();
}

function findSession() {
  const input = $('#treeFilter');
  input.focus();
  input.select();
}
$('#treeFilter').addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key !== 'Enter' && e.key !== 'Escape') return;
  // Enter 는 맨 위 세션을 연다. 어느 쪽이든 검색어를 비우고 터미널로 돌아간다.
  const first = e.key === 'Enter' && $('#tree .node.session');
  e.target.value = '';
  S.filter = '';
  renderTree();
  if (first) openTab([first.dataset.id]);
  else focusActive();
});

const COMMANDS = {
  newSession: () => editSession(null),
  findSession,
  splitRow: () => splitPane('row'),
  splitCol: () => splitPane('col'),
  closePane: () => { const p = activePane(); if (p) closePane(p.id); },
  closeTab: () => { if (S.activeTab) closeTab(S.activeTab); },
  prevTab: () => cycleTab(-1),
  nextTab: () => cycleTab(1),
  paneLeft: () => movePane('left'),
  paneRight: () => movePane('right'),
  paneUp: () => movePane('up'),
  paneDown: () => movePane('down'),
  clear: () => activePane()?.term.clear(),
  broadcast: toggleBroadcast,
  sftp: toggleSftp,
  fontUp: () => setFontSize(S.fontSize + 1),
  fontDown: () => setFontSize(S.fontSize - 1),
  fontReset: () => setFontSize(FONT_SIZE.base),
  selectAll,
};
for (let n = 1; n <= 9; n++) COMMANDS[`tab${n}`] = () => { if (S.tabs[n - 1]) activateTab(S.tabs[n - 1].id); };

// 대화상자가 열려 있으면 그 안의 입력에 방해되지 않게 전체 선택만 받는다.
function runCommand(name) {
  if (!Object.hasOwn(COMMANDS, name)) return;
  if (name !== 'selectAll' && document.querySelector('dialog[open]')) return;
  COMMANDS[name]();
}
// 메뉴에서 고른 명령. 단축키를 메뉴가 먼저 가로채는 경우에도 이 길로 들어온다.
api.on('menu:cmd', runCommand);

// 한글 입력 상태에서도 같은 키로 동작하도록 글자(key)가 아닌 자판 위치(code)로 판단한다.
function shortcutOf(e) {
  if (!e.metaKey || e.ctrlKey) return null;
  const shift = e.shiftKey;
  if (e.altKey) return shift ? null : { ArrowLeft: 'paneLeft', ArrowRight: 'paneRight', ArrowUp: 'paneUp', ArrowDown: 'paneDown' }[e.key] || null;
  const plain = (name) => (shift ? null : name);
  switch (e.code) {
    case 'KeyD': return shift ? 'splitCol' : 'splitRow';
    case 'KeyW': return shift ? 'closeTab' : 'closePane';
    case 'KeyI': return shift ? 'broadcast' : null;
    case 'KeyB': return plain('sftp');
    case 'KeyN': return plain('newSession');
    case 'KeyP': return plain('findSession');
    case 'KeyK': return plain('clear');
    case 'KeyA': return plain('selectAll');
    case 'Equal': return 'fontUp';
    case 'Minus': return plain('fontDown');
    case 'Digit0': return plain('fontReset');
    case 'BracketLeft': return shift ? 'prevTab' : null;
    case 'BracketRight': return shift ? 'nextTab' : null;
    default: return /^Digit[1-9]$/.test(e.code) ? plain(`tab${e.code.slice(5)}`) : null;
  }
}
window.addEventListener('keydown', (e) => {
  const name = shortcutOf(e);
  if (!name) return;
  e.preventDefault();
  e.stopPropagation();
  runCommand(name);
}, true);

// ---------- boot ----------
$('#sftpFollow').classList.toggle('on', S.follow);
// SFTP 패널은 기본으로 열어 두고, 닫았으면 다음 실행 때도 닫힌 채로 시작한다.
if (pref('sftpOpen', true) !== false) toggleSftp();
api.store.get().then(applyState, fail);
renderTabs();

'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, session, clipboard } = require('electron');
const { fileURLToPath } = require('url');
const path = require('path');
const crypto = require('crypto');

const store = require('./src/store');
const ssh = require('./src/ssh');
const sftp = require('./src/sftp');
const sshconfig = require('./src/sshconfig');

const IMPORT_FOLDER = 'ssh-config';
const CLIP_MAX = 10 * 1024 * 1024;
const INDEX_HTML = path.join(__dirname, 'renderer', 'index.html');
let win = null;

// IPC 는 우리 창의 최상위 프레임이 앱 화면(index.html)을 띄운 상태일 때만 받는다.
function trusted(e) {
  try {
    const frame = e.senderFrame;
    return !!win && e.sender === win.webContents && frame === win.webContents.mainFrame && fileURLToPath(frame.url) === INDEX_HTML;
  } catch {
    return false;
  }
}

const send = (channel, ...args) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
};

// ---- 렌더러에 값을 물어보는 프롬프트 (비밀번호, OTP 등) ----
let promptSeq = 0;
const pendingPrompts = new Map();
function prompt(text, secret) {
  if (!win) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = ++promptSeq;
    pendingPrompts.set(id, resolve);
    send('ui:prompt', { id, text, secret: !!secret });
  });
}

async function confirm(message, detail, okLabel = '확인', type = 'question') {
  const { response } = await dialog.showMessageBox(win, {
    type, message, detail, buttons: [okLabel, '취소'], defaultId: 1, cancelId: 1,
  });
  return response === 0;
}

// ---- 호스트 키 검증: 첫 접속 때 지문을 확인받고, 이후 바뀌면 경고한다 ----
// 같은 서버로 여러 창이 동시에 접속해도 확인 창은 한 번만 띄운다.
const verifying = new Map();
function verifyHost(s, key) {
  const fp = `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
  const id = `[${s.host}]:${s.port}`;
  if (store.getKnownHost(id) === fp) return Promise.resolve(true);
  const k = `${id} ${fp}`;
  if (!verifying.has(k)) verifying.set(k, askHostKey(s, id, fp).finally(() => verifying.delete(k)));
  return verifying.get(k);
}

async function askHostKey(s, id, fp) {
  const known = store.getKnownHost(id);
  if (known === fp) return true;
  if (!win) return false;
  if (!known) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      message: `처음 접속하는 서버입니다: ${s.host}:${s.port}`,
      detail: `호스트 키 지문\n${fp}\n\n지문이 맞으면 접속을 누르세요. 다음부터는 묻지 않습니다.`,
      buttons: ['접속', '취소'], defaultId: 0, cancelId: 1,
    });
    if (response !== 0) return false;
  } else {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      message: `서버의 호스트 키가 바뀌었습니다: ${s.host}:${s.port}`,
      detail: `저장된 지문\n${known}\n\n지금 받은 지문\n${fp}\n\n서버를 재설치한 게 아니라면 중간자 공격일 수 있습니다.`,
      buttons: ['접속 취소', '새 키를 신뢰하고 접속'], defaultId: 0, cancelId: 0,
    });
    if (response !== 1) return false;
  }
  store.setKnownHost(id, fp);
  return true;
}

ssh.init({ log: (paneId, text) => send('op:log', paneId, { t: Date.now(), text }), getSession: store.getSession, getSecret: store.getSecret, getLoginSteps: store.getLoginSteps, verifyHost, prompt });

function importSshConfig() {
  const state = store.publicState();
  const existing = new Map(state.sessions.filter((s) => s.folder === IMPORT_FOLDER).map((s) => [s.name, s.id]));
  const parsed = sshconfig.parse();
  const ids = new Map(existing);
  let added = 0;
  for (const h of parsed) {
    if (existing.has(h.name)) continue;
    ids.set(h.name, store.saveSession({ ...h, folder: IMPORT_FOLDER }).id);
    added++;
  }
  // ProxyJump 가 같은 config 안의 별칭이면 점프 호스트로 연결한다.
  const unresolved = [];
  for (const h of parsed) {
    if (!h.proxyJump || existing.has(h.name)) continue;
    const jumpId = ids.get(h.proxyJump);
    if (jumpId && jumpId !== ids.get(h.name)) {
      store.saveSession({ ...store.getSession(ids.get(h.name)), jumpId });
    } else {
      unresolved.push(`${h.name} -> ${h.proxyJump}`);
    }
  }
  return { added, skipped: parsed.length - added, unresolved };
}

function registerIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
    if (!trusted(e)) throw new Error('허용되지 않은 요청입니다');
    return fn(...args);
  });
  const on = (channel, fn) => ipcMain.on(channel, (e, ...args) => {
    if (trusted(e)) fn(...args);
  });
  const progress = (paneId) => (job) => send('sftp:progress', { ...job, paneId });

  handle('store:get', () => store.publicState());
  handle('store:saveSession', (input) => { store.saveSession(input); return store.publicState(); });
  handle('store:duplicateSession', (id) => { store.duplicateSession(id); return store.publicState(); });
  handle('store:deleteSession', async (id) => {
    const s = store.getSession(id);
    if (s && await confirm(`세션 "${s.name}"을(를) 삭제할까요?`, '저장된 비밀번호도 함께 지워집니다.', '삭제', 'warning')) store.deleteSession(id);
    return store.publicState();
  });
  handle('store:addFolder', (p) => { store.addFolder(p); return store.publicState(); });
  handle('store:deleteFolder', async (p) => {
    if (await confirm(`폴더 "${p}"을(를) 삭제할까요?`, '안에 있는 세션은 삭제되지 않고 상위 폴더로 옮겨집니다.', '삭제', 'warning')) store.deleteFolder(p);
    return store.publicState();
  });
  handle('store:saveSnippet', (input) => { store.saveSnippet(input); return store.publicState(); });
  handle('store:deleteSnippet', async (id) => {
    const sn = store.getSnippet(id);
    if (sn && await confirm(`명령 "${sn.name}"을(를) 삭제할까요?`, sn.command, '삭제', 'warning')) store.deleteSnippet(id);
    return store.publicState();
  });
  handle('store:importSshConfig', () => ({ result: importSshConfig(), state: store.publicState() }));
  handle('store:pickKey', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '개인 키 파일 선택', defaultPath: path.join(app.getPath('home'), '.ssh'),
      properties: ['openFile', 'showHiddenFiles'],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  handle('ssh:connect', ({ paneId, sessionId, cols, rows }) => ssh.open(paneId, sessionId, cols, rows, {
    onStatus: (text) => send('term:status', paneId, text),
    onData: (data) => send('term:data', paneId, data),
    onClose: () => send('term:closed', paneId),
  }));
  on('ssh:input', (paneId, data, binary) => {
    if (typeof data === 'string') ssh.write(paneId, binary ? Buffer.from(data, 'binary') : data);
  });
  on('ssh:resize', (paneId, cols, rows) => ssh.resize(paneId, cols, rows));
  on('ssh:close', (paneId) => ssh.close(paneId));
  handle('ssh:cwd', (paneId) => ssh.cwd(paneId));

  handle('sftp:list', (paneId, dir) => sftp.list(paneId, dir));
  handle('sftp:mkdir', (paneId, p) => sftp.mkdir(paneId, p));
  handle('sftp:rename', (paneId, from, to) => sftp.rename(paneId, from, to));
  handle('sftp:remove', async (paneId, paths) => {
    const what = paths.length === 1 ? `"${path.posix.basename(paths[0])}"` : `${paths.length}개 항목`;
    if (!await confirm(`서버에서 ${what}을(를) 삭제할까요?`, '폴더는 안의 내용까지 모두 삭제되며 되돌릴 수 없습니다.', '삭제', 'warning')) return false;
    await sftp.remove(paneId, paths);
    return true;
  });
  handle('sftp:download', async (paneId, remotePaths) => {
    const r = await dialog.showOpenDialog(win, {
      title: '저장할 폴더 선택', defaultPath: app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled) return false;
    sftp.download(paneId, remotePaths, r.filePaths[0], progress(paneId));
    return true;
  });
  const startUpload = (paneId, localPaths, remoteDir) => {
    sftp.upload(paneId, localPaths, remoteDir, progress(paneId), async (name) => {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', message: `서버에 "${name}"이(가) 이미 있습니다.`,
        buttons: ['덮어쓰기', '건너뛰기', '취소'], defaultId: 1, cancelId: 2,
      });
      return ['overwrite', 'skip', 'cancel'][response];
    });
  };
  handle('sftp:upload', (paneId, localPaths, remoteDir) => {
    const paths = (Array.isArray(localPaths) ? localPaths : []).filter((p) => typeof p === 'string' && path.isAbsolute(p));
    if (paths.length) startUpload(paneId, paths, remoteDir);
    return paths.length > 0;
  });
  handle('sftp:pickUpload', async (paneId, remoteDir) => {
    const r = await dialog.showOpenDialog(win, {
      title: '업로드할 파일 선택', properties: ['openFile', 'openDirectory', 'multiSelections'],
    });
    if (r.canceled) return false;
    startUpload(paneId, r.filePaths, remoteDir);
    return true;
  });

  // 터미널에서 범위를 고르면 화면 쪽이 그 글자를 보내 온다. 화면 쪽은 클립보드에 쓰기만 하고 읽지 않는다.
  on('clip:write', (text) => {
    if (typeof text === 'string' && text.length > 0 && text.length <= CLIP_MAX) clipboard.writeText(text);
  });

  handle('ui:confirm', (message, detail, okLabel) => confirm(String(message), String(detail || ''), String(okLabel || '확인'), 'warning'));
  on('ui:promptReply', (id, value) => {
    const resolve = pendingPrompts.get(id);
    if (!resolve) return;
    pendingPrompts.delete(id);
    resolve(typeof value === 'string' ? value : null);
  });
}

// 단축키는 메뉴에도 보여 준다. 메뉴에서 고르거나 메뉴가 단축키를 가로채면 화면 쪽의 같은 명령을 실행한다.
// 기본 메뉴의 Cmd+W(창 닫기), Cmd+A(전체 선택), Cmd+=/-/0(화면 확대)은 앱 안의 동작으로 바꿔 쓴다.
function buildMenu() {
  const cmd = (label, accelerator, name) => ({ label, accelerator, click: () => send('menu:cmd', name) });
  const sep = { type: 'separator' };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { label: '편집', submenu: [{ role: 'undo' }, { role: 'redo' }, sep, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, cmd('전체 선택', 'CmdOrCtrl+A', 'selectAll')] },
    { label: '세션', submenu: [cmd('새 세션', 'CmdOrCtrl+N', 'newSession'), cmd('세션 찾기', 'CmdOrCtrl+P', 'findSession')] },
    {
      label: '터미널',
      submenu: [
        cmd('좌우 분할', 'CmdOrCtrl+D', 'splitRow'), cmd('상하 분할', 'CmdOrCtrl+Shift+D', 'splitCol'), sep,
        cmd('분할 창 닫기', 'CmdOrCtrl+W', 'closePane'), cmd('탭 닫기', 'CmdOrCtrl+Shift+W', 'closeTab'), sep,
        cmd('이전 탭', 'CmdOrCtrl+Shift+[', 'prevTab'), cmd('다음 탭', 'CmdOrCtrl+Shift+]', 'nextTab'),
        cmd('왼쪽 창으로', 'CmdOrCtrl+Alt+Left', 'paneLeft'), cmd('오른쪽 창으로', 'CmdOrCtrl+Alt+Right', 'paneRight'),
        cmd('위쪽 창으로', 'CmdOrCtrl+Alt+Up', 'paneUp'), cmd('아래쪽 창으로', 'CmdOrCtrl+Alt+Down', 'paneDown'), sep,
        cmd('화면 지우기', 'CmdOrCtrl+K', 'clear'), cmd('동시 입력 켜기/끄기', 'CmdOrCtrl+Shift+I', 'broadcast'),
      ],
    },
    {
      label: '보기',
      submenu: [
        cmd('SFTP 패널', 'CmdOrCtrl+B', 'sftp'), sep,
        cmd('글자 크게', 'CmdOrCtrl+=', 'fontUp'), cmd('글자 작게', 'CmdOrCtrl+-', 'fontDown'), cmd('기본 글자 크기', 'CmdOrCtrl+0', 'fontReset'), sep,
        { role: 'togglefullscreen' }, { role: 'toggleDevTools' },
      ],
    },
    { label: '윈도우', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
  ]));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 560,
    title: 'SSHDeck', backgroundColor: '#1b1c1f',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.loadFile(INDEX_HTML);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    const n = ssh.count();
    if (n === 0) return;
    const answer = dialog.showMessageBoxSync(win, {
      type: 'warning', message: `연결된 세션이 ${n}개 있습니다. 종료할까요?`,
      buttons: ['종료', '취소'], defaultId: 1, cancelId: 1,
    });
    if (answer !== 0) e.preventDefault();
  });
  win.on('closed', () => {
    ssh.closeAll();
    for (const resolve of pendingPrompts.values()) resolve(null);
    pendingPrompts.clear();
    win = null;
  });
}

// 스트림 오류 하나로 앱 전체가 죽어 열린 세션을 모두 잃지 않게 한다.
process.on('uncaughtException', (e) => {
  console.error('[uncaught]', e);
  send('ui:error', `내부 오류: ${e.message}`);
});

app.whenReady().then(() => {
  // 카메라, 마이크, 알림 등 웹 권한 요청은 쓰지 않으므로 모두 거부한다.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  try {
    store.load();
  } catch (e) {
    const answer = dialog.showMessageBoxSync({
      type: 'error', message: '저장된 세션을 읽을 수 없습니다', detail: `${e.message}\n\nKeychain 접근을 거부했거나 다른 Mac에서 복사한 파일일 수 있습니다.`,
      buttons: ['종료', '기존 파일을 백업하고 새로 시작'], defaultId: 0, cancelId: 0,
    });
    if (answer !== 1) { app.exit(1); return; }
    store.resetWithBackup();
  }
  registerIpc();
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (!win) createWindow();
  });
});

app.on('window-all-closed', () => app.quit());

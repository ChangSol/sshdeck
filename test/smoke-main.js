'use strict';
// ui-smoke.js 가 Electron 의 진입점으로 실행한다. 앱 본체(main.js)에는 테스트 코드를 두지 않는다.
const { app, dialog, clipboard, Menu } = require('electron');
const fs = require('fs');
const path = require('path');

const T = JSON.parse(process.env.SMOKE_CFG);
app.setPath('userData', T.userData);
// 테스트 창이 다른 창에 가려져도 화면 갱신이 멈추지 않게 한다 (멈추면 새 분할 창이 접속을 시작하지 못한다).
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion,CalculateNativeWinOcclusion');

// 네이티브 대화상자는 자동으로 응답하고 기록한다.
const boxes = [];
let boxAnswer = () => 0;
let syncAnswer = 0;
dialog.showMessageBox = async (_w, o) => { boxes.push(o.message); return { response: boxAnswer(o) }; };
dialog.showMessageBoxSync = (_w, o) => { boxes.push(o.message); return syncAnswer; };
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(T.tmp, 'back')] });
// 클립보드는 실제 시스템 클립보드 대신 기록만 한다 (테스트가 사용자의 클립보드를 덮어쓰지 않게).
const clips = [];
clipboard.writeText = (text) => { clips.push(text); };

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(win) {
  const logs = [];
  win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') logs.push(e.message); });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const until = async (code, ms = 10000) => {
    for (const t = Date.now(); Date.now() - t < ms; await wait(100)) if (await js(code)) return true;
    return false;
  };
  const answerPrompt = async (value) => {
    if (!await until(`document.querySelector('#promptDlg').open`)) return null;
    const title = await js(`document.querySelector('#promptTitle').textContent`);
    await js(`document.querySelector('#promptInput').value = ${JSON.stringify(value)}; document.querySelector('#promptForm').requestSubmit(); true`);
    await until(`!document.querySelector('#promptDlg').open`, 2000);
    return title;
  };
  // 모든 터미널의 화면 출력이 잠깐 멈출 때까지 기다린다 (셸이 뜨는 중에 입력을 보내면 사라질 수 있다).
  const settle = async (ms = 15000) => {
    let prev = null;
    let same = 0;
    for (const t = Date.now(); Date.now() - t < ms && same < 4; await wait(200)) {
      const cur = await js(`[...S.panes.values()].map((p) => (p.opened ? __screen(p) : '')).join('\\u0000')`);
      same = cur === prev ? same + 1 : 0;
      prev = cur;
    }
  };
  const R = {};

  await js(`
    globalThis.__sid = (name) => S.sessions.find((s) => s.name === name)?.id;
    globalThis.__panes = (name) => [...S.panes.values()].filter((p) => p.name === name);
    globalThis.__screen = (p) => { const b = p.term.buffer.active; let o = ''; for (let i = 0; i < b.length; i++) o += b.getLine(i).translateToString(true) + '\\n'; return o; };
    true`);

  // A. 세션 만들기 (실제 저장 경로를 탄다)
  R.sessions = await js(`(async () => {
    const mk = async (o) => applyState(await api.store.saveSession(o));
    const key = { host: '127.0.0.1', port: ${T.sshdPort}, user: ${JSON.stringify(T.user)}, auth: 'key', keyPath: ${JSON.stringify(T.clientKey)} };
    const pw = { host: '127.0.0.1', port: ${T.pwPort}, auth: 'password', folder: '비밀번호' };
    await mk({ ...key, name: 'bastion', folder: '회사' });
    await mk({ ...key, name: 'dev-1', folder: '회사/dev', jumpId: __sid('bastion') });
    await mk({ ...key, name: 'dev-2', folder: '회사/dev', jumpId: __sid('bastion') });
    await mk({ ...key, name: 'dev-3', folder: '회사/dev', jumpId: __sid('bastion') });
    await mk({ ...pw, name: 'pw-saved', user: 'alice', password: 'pw-secret' });
    await mk({ ...pw, name: 'pw-bad', user: 'alice', password: 'wrong' });
    await mk({ ...pw, name: 'pw-ask', user: 'bob' });
    await mk({ ...pw, name: 'otp', user: 'otp' });
    await mk({ ...pw, name: 'auto', user: 'alice', password: 'pw-secret', steps: [
      { wait: '$', send: 'echo auto-ok' },
      { wait: '$', send: 'step-secret', masked: true },
    ] });
    return S.sessions.length;
  })()`);

  // B. 비밀번호는 암호화되어 저장되고 화면 쪽으로는 나가지 않는다
  const raw = fs.readFileSync(path.join(T.userData, 'sessions.enc')).toString('latin1');
  R.plaintextInFile = ['pw-secret', 'pw-saved', '127.0.0.1', 'bastion', 'alice', 'step-secret', 'auto-ok'].some((w) => raw.includes(w));
  R.legacyFileRemoved = !fs.existsSync(path.join(T.userData, 'sessions.json'));
  R.legacyMigrated = await js(`!!__sid('legacy-migrated')`);
  R.rendererSeesSecret = await js(`JSON.stringify(S.sessions).includes('secret') || JSON.stringify(S.sessions).includes('pw-secret')`);
  R.stepSecretHidden = await js(`(() => { const st = S.sessions.find((s) => s.name === 'auto').steps; return !JSON.stringify(S.sessions).includes('step-secret') && st.length === 2 && st[1].masked && st[1].hasValue && st[1].send === '' && !('enc' in st[1]); })()`);
  R.stepRejected = await js(`api.store.saveSession({ host: 'h', user: 'u', steps: [{ wait: '', send: '', masked: true }] }).then(() => false, (e) => /보낼 값/.test(e.message))`);
  R.hasPasswordFlag = await js(`S.sessions.find((s) => s.name === 'pw-saved').hasPassword`);
  R.jumpCycleRejected = await js(`api.store.saveSession({ ...S.sessions.find((s) => s.name === 'bastion'), jumpId: __sid('dev-1') }).then(() => false, (e) => /순환/.test(e.message))`);

  // C. 폴더 전체를 한 탭에 분할로 (점프 경유, 첫 접속 호스트 키 확인은 한 번만)
  await js(`openTab(sessionsIn('회사/dev').map((s) => s.id)); true`);
  R.devReady = await until(`[...S.panes.values()].length === 3 && [...S.panes.values()].every((p) => p.state === 'ready')`);
  R.hostKeyDialogs = boxes.filter((m) => m.includes('처음 접속')).length;

  // D. 동시 입력
  await settle();
  await js(`toggleBroadcast(); onInput(activePane(), 'echo smoke-$((5+5))\\r'); true`);
  R.broadcast = await until(`[...S.panes.values()].every((p) => __screen(p).includes('smoke-10'))`, 8000);
  await settle();
  // 동시 입력 중 여러 줄 붙여넣기는 확인을 거친다
  const paste = (text) => js(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(text)}); activePane().term.textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true; })()`);
  boxAnswer = () => 1;
  await paste('echo denied-$((3+3))\n');
  await wait(800);
  R.pasteCancelled = (await js(`[...S.panes.values()].filter((p) => __screen(p).includes('denied-6')).length`)) === 0
    && boxes.some((m) => m.includes('붙여넣을까요'));
  boxAnswer = () => 0;
  await paste('echo pasted-$((4+4))\n');
  await settle();
  // zsh 는 bracketed paste 로 받아 바로 실행하지 않으므로 Enter 를 보내 실행시킨다.
  await js(`onInput(activePane(), '\\r'); true`);
  R.pasteConfirmed = await until(`[...S.panes.values()].every((p) => __screen(p).includes('pasted-8'))`, 8000);
  await settle();
  await js(`toggleBroadcast(); onInput(activePane(), 'echo solo-$((1+1))\\r'); true`);
  await wait(800);
  R.soloOnlyOne = await js(`[...S.panes.values()].filter((p) => __screen(p).includes('solo-2')).length`);

  // D2. 줄 편집 단축키: Cmd+왼쪽으로 줄 맨 앞에 가서 빠진 글자를 넣고, Option+Backspace 로 단어를 지운다
  const key = (k, mod) => js(`activePane().term.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, ${mod}: true, bubbles: true, cancelable: true })); true`);
  await settle();
  await js(`onInput(activePane(), 'cho k-$((20+3)) dropme'); true`);
  await key('Backspace', 'altKey');
  await key('ArrowLeft', 'metaKey');
  await js(`onInput(activePane(), 'e'); true`);
  await key('ArrowRight', 'metaKey');
  await js(`onInput(activePane(), '\\r'); true`);
  R.editKeys = await until(`/^k-23$/m.test(__screen(activePane()))`, 6000);
  await settle();

  // D3. 단축키와 범위 선택 자동 복사 (실제 키 이벤트와 메뉴 클릭으로 실행)
  const cmdKey = (code, k, extra = {}) => js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { code: ${JSON.stringify(code)}, key: ${JSON.stringify(k)}, metaKey: true, ...${JSON.stringify(extra)}, bubbles: true, cancelable: true })); true`);
  const menuClick = (label) => Menu.getApplicationMenu().items.flatMap((m) => m.submenu?.items || []).find((i) => i.label === label).click();
  await js(`activePane().term.focus(); true`);
  await cmdKey('KeyA', 'a');
  await wait(500);
  const selected = await js(`activePane().term.getSelection()`);
  R.autoCopy = selected.includes('k-23') && clips.length === 1 && clips[0] === selected;
  await js(`activePane().term.clearSelection(); true`);
  await js(`globalThis.__dev = tabPanes(curTab()).map((p) => p.id); setActivePane(__dev[0]); activePane().term.focus(); true`);
  await cmdKey('ArrowDown', 'ArrowDown', { altKey: true });
  const down = await js(`curTab().active === __dev[1]`);
  await cmdKey('ArrowRight', 'ArrowRight', { altKey: true });
  R.paneMove = down && await js(`curTab().active === __dev[2]`);
  await js(`setActivePane(__dev[0]); activePane().term.focus(); true`);
  menuClick('글자 크게');
  const bigger = await until(`activePane().term.options.fontSize === 14`, 2000);
  await cmdKey('Digit0', '0');
  R.fontSize = bigger && await js(`[...S.panes.values()].every((p) => p.term.options.fontSize === 13)`);
  await cmdKey('KeyK', 'k');
  R.clearKey = await js(`__screen(activePane()).split('\\n').filter((l) => l.trim()).length <= 1 && !__screen(activePane()).includes('k-23')`);

  // E. SFTP: Finder 에서 끌어다 놓기 업로드 (실제 드래그 이벤트를 주입)
  const remote = path.join(T.tmp, 'remote');
  R.sftpOpenByDefault = await js(`S.sftpOpen && !document.querySelector('#sftp').hidden && document.querySelector('#btnSftp').className === 'on'`);
  await until(`F.path !== ''`);
  await js(`sftpLoad(${JSON.stringify(remote)}); true`);
  R.sftpCd = await until(`F.path === ${JSON.stringify(remote)}`);
  const rect = await js(`(() => { const r = document.querySelector('#sftpList').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  const data = { items: [], files: [path.join(T.tmp, 'local', 'drop.txt'), path.join(T.tmp, 'local', 'dropdir')], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await dbg.sendCommand('Input.dispatchDragEvent', { type, ...rect, data });
  dbg.detach();
  R.dropUpload = await until(`F.entries.some((e) => e.name === 'drop.txt') && F.entries.some((e) => e.name === 'dropdir' && e.dir)`)
    && fs.readFileSync(path.join(remote, 'drop.txt'), 'utf8') === 'dropped'
    && fs.existsSync(path.join(remote, 'dropdir', 'in.txt'));

  // F. 다운로드, 새 폴더 목록 반영
  await js(`sftpDownload(['drop.txt', 'dropdir']); true`);
  const back = path.join(T.tmp, 'back');
  for (const t = Date.now(); Date.now() - t < 8000 && !fs.existsSync(path.join(back, 'dropdir', 'in.txt')); await wait(100));
  R.download = fs.existsSync(path.join(back, 'drop.txt')) && fs.existsSync(path.join(back, 'dropdir', 'in.txt'));
  fs.writeFileSync(path.join(T.tmp, 'smoke-sftp.png'), (await win.webContents.capturePage()).toPNG());

  // F2. 터미널 따라가기: 터미널에서 cd 하면 파일 목록이 그 폴더로 옮겨 간다. 끄면 따라가지 않는다
  const local = path.join(T.tmp, 'local');
  await js(`onInput(activePane(), ${JSON.stringify(`cd ${local}\r`)}); true`);
  R.followCwd = await until(`F.path === ${JSON.stringify(local)}`, 8000);
  await js(`toggleFollow(); onInput(activePane(), ${JSON.stringify(`cd ${remote}\r`)}); true`);
  await wait(2500);
  R.followOff = (await js(`F.path`)) === local;
  await js(`toggleFollow(); true`);
  R.followBackOn = await until(`F.path === ${JSON.stringify(remote)}`, 8000);

  // F2b. 기록: 앱이 서버에 보낸 요청을 볼 수 있다
  await js(`document.querySelector('#sftpLog').click(); true`);
  const logText = await js(`document.querySelector('#logDlg').open ? document.querySelector('#logBody').textContent : ''`);
  R.opLog = ['subsystem sftp', `put ${path.join(T.tmp, 'local', 'drop.txt')} -> ${remote}/drop.txt`, `get ${remote}/drop.txt -> `, `ls ${local}`, 'exec 터미널 위치 조회 -> ', 'readlink "/proc/$p/cwd"']
    .every((w) => logText.includes(w));
  await wait(400);
  fs.writeFileSync(path.join(T.tmp, 'smoke-log.png'), (await win.webContents.capturePage()).toPNG());
  await js(`document.querySelector('#logClose').click(); true`);

  // F3. 자주 쓰는 명령: 기본 예시가 있고, 누르면 고른 파일과 현재 폴더를 채워 터미널에 넣는다 (Enter 전에는 실행되지 않는다)
  R.snippetDefaults = await js(`S.snippets.length >= 3 && document.querySelectorAll('#snippets .snippet').length === S.snippets.length`);
  await js(`api.store.saveSnippet({ name: 'snip-test', command: 'echo snip-$((6+1)) {dir} {file}' }).then(applyState)`);
  R.snippetNeedsFile = await js(`(() => { F.sel.clear(); runSnippet(S.snippets.find((s) => s.name === 'snip-test')); return document.querySelector('#toast').textContent.includes('파일을 먼저 선택'); })()`);
  // 서버가 준 파일 이름에 제어 문자가 있으면 터미널에 넣지 않는다
  R.snippetControlChar = await js(`(() => { F.sel.clear(); F.sel.add('x\\u0003rm -rf ~\\r'); runSnippet(S.snippets.find((s) => s.name === 'snip-test')); return document.querySelector('#toast').textContent.includes('제어 문자'); })()`);
  await wait(500);
  R.snippetControlChar = R.snippetControlChar && !(await js(`__screen(activePane()).includes('snip-')`));
  await js(`F.sel.clear(); F.sel.add('drop.txt'); runSnippet(S.snippets.find((s) => s.name === 'snip-test')); true`);
  await wait(700);
  const flat = `__screen(activePane()).replace(/\\n/g, '')`;
  R.snippetNotRun = !(await js(`${flat}.includes('snip-7')`));
  await js(`onInput(activePane(), '\\r'); true`);
  R.snippetRun = await until(`${flat}.includes(${JSON.stringify(`snip-7 ${remote} ${remote}/drop.txt`)})`, 5000);

  // G. 저장된 비밀번호로 접속 / 틀린 비밀번호
  await js(`openTab([__sid('pw-saved')]); true`);
  R.pwSaved = await until(`__panes('pw-saved')[0]?.state === 'ready' && __screen(__panes('pw-saved')[0]).includes('PWSHELL alice')`);
  await js(`openTab([__sid('pw-bad')]); true`);
  R.pwBad = await until(`__panes('pw-bad')[0]?.state === 'closed' && __screen(__panes('pw-bad')[0]).includes('인증에 실패')`);

  // H. 비밀번호를 저장하지 않은 세션: 물어보고, 같은 세션을 다시 열 때는 묻지 않는다
  await js(`openTab([__sid('pw-ask')]); true`);
  R.pwAskTitle = await answerPrompt('pw-secret');
  R.pwAsk = await until(`__panes('pw-ask')[0]?.state === 'ready'`);
  await js(`splitPane('row', __sid('pw-ask')); true`);
  R.pwAskRemembered = await until(`__panes('pw-ask').length === 2 && __panes('pw-ask').every((p) => p.state === 'ready')`, 5000)
    && !(await js(`document.querySelector('#promptDlg').open`));

  // I. 비밀번호 + OTP (keyboard-interactive)
  await js(`openTab([__sid('otp')]); true`);
  await answerPrompt('anything');
  R.otpTitle = await answerPrompt('123456');
  R.otp = await until(`__panes('otp')[0]?.state === 'ready'`);

  // I2. 접속 후 자동 입력: 편집 창에서 비밀값을 비워 둔 채 저장해도 값이 유지되고, 접속하면 단계가 차례로 입력된다
  await js(`editSession(S.sessions.find((s) => s.name === 'auto')); true`);
  const rows = await js(`[...document.querySelectorAll('#stepList .step')].map((r) => [r.querySelector('.step-wait').value, r.querySelector('.step-send').value, r.querySelector('.step-send').type])`);
  await js(`document.querySelector('#stepAdd').click(); true`);
  fs.writeFileSync(path.join(T.tmp, 'smoke-dialog.png'), (await win.webContents.capturePage()).toPNG());
  await js(`document.querySelector('#sessionForm').requestSubmit(); true`);
  R.stepDialog = JSON.stringify(rows) === JSON.stringify([['$', 'echo auto-ok', 'text'], ['$', '', 'password']])
    && await until(`!document.querySelector('#sessionDlg').open`, 3000)
    && await js(`(() => { const st = S.sessions.find((s) => s.name === 'auto').steps; return st.length === 2 && st[1].hasValue; })()`);
  await js(`openTab([__sid('auto')]); true`);
  R.autoSteps = await until(`__panes('auto')[0]?.state === 'ready' && __screen(__panes('auto')[0]).includes('echo auto-ok') && __screen(__panes('auto')[0]).includes('step-secret')`);

  // J. 호스트 키가 바뀐 서버는 막는다
  require('../src/store').setKnownHost(`[127.0.0.1]:${T.sshdPort}`, 'SHA256:bogus');
  await js(`openTab([__sid('bastion')]); true`);
  R.hostKeyChangedBlocked = await until(`__panes('bastion')[0]?.state === 'closed'`)
    && boxes.some((m) => m.includes('호스트 키가 바뀌었습니다'));

  // K. 저장된 비밀번호 지우기
  R.clearPassword = await js(`api.store.saveSession({ ...S.sessions.find((s) => s.name === 'pw-saved'), clearPassword: true }).then((st) => st.sessions.find((s) => s.name === 'pw-saved').hasPassword === false)`);

  // K2. 탭 이동, 세션 찾기 (Cmd+P 로 검색 칸에 가서 Enter 로 연다)
  const tabIdx = await js(`S.tabs.indexOf(curTab())`);
  await cmdKey('BracketRight', '}', { shiftKey: true });
  R.tabCycle = await js(`S.tabs.indexOf(curTab()) === (${tabIdx} + 1) % S.tabs.length`);
  const tabCount = await js(`S.tabs.length`);
  await cmdKey('KeyP', 'p');
  const inFilter = await js(`document.activeElement.id === 'treeFilter'`);
  await js(`(() => { const f = document.activeElement; f.value = 'dev-2'; f.dispatchEvent(new Event('input')); f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  R.findSession = inFilter && await until(`S.tabs.length === ${tabCount + 1} && tabPanes(curTab())[0].name === 'dev-2'`, 3000);
  R.findSession = R.findSession && await js(`document.querySelector('#treeFilter').value === '' && S.filter === ''`);

  // L. 분할 창 닫기, 연결 중 창 닫기 확인
  const before = await js(`S.panes.size`);
  await js(`closePane(activePane().id); true`);
  R.closePane = (await js(`S.panes.size`)) === before - 1;
  syncAnswer = 1;
  win.close();
  await wait(300);
  R.closeConfirm = !win.isDestroyed() && boxes.some((m) => m.includes('연결된 세션'));

  await js(`activateTab(S.tabs[0].id); true`);
  await wait(500);
  fs.writeFileSync(path.join(T.tmp, 'smoke.png'), (await win.webContents.capturePage()).toPNG());
  R.rendererErrors = logs;
  return R;
}

app.on('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', async () => {
    let result;
    try {
      result = await run(win);
    } catch (e) {
      result = { error: e.stack };
    }
    fs.writeFileSync(T.out, JSON.stringify(result, null, 1));
    app.exit(0);
  });
});

require('../main.js');

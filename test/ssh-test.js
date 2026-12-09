'use strict';
// 임시 sshd 를 로컬 포트에 띄워 접속, 점프, SFTP 를 실제로 검증한다. Electron 없이 node 로 실행.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const assert = require('assert');
const { Server, utils } = require('ssh2');
const ssh = require('../src/ssh');
const sftp = require('../src/sftp');

const tmp = path.join(__dirname, 'tmp');
const PORT = 22622;
const user = os.userInfo().username;

const waitPort = async () => {
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise((res) => {
      const s = net.connect(PORT, '127.0.0.1', () => { s.destroy(); res(true); });
      s.on('error', () => res(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('sshd did not start');
};

async function shellRun(paneId, sessionId, command, expect) {
  let out = '';
  let closed = false;
  await ssh.open(paneId, sessionId, 100, 30, {
    onStatus: (t) => console.log('  status:', t),
    onData: (d) => { out += d.toString(); },
    onClose: () => { closed = true; },
  });
  ssh.write(paneId, `${command}\n`);
  for (let i = 0; i < 50 && !out.includes(expect); i++) await new Promise((r) => setTimeout(r, 100));
  assert(out.includes(expect), `expected "${expect}" in shell output, got: ${out.slice(-300)}`);
  return () => closed;
}

(async () => {
  fs.mkdirSync(tmp, { recursive: true });
  const hostKey = path.join(tmp, 'host_key');
  const clientKey = path.join(tmp, 'client_key');
  for (const k of [hostKey, clientKey]) {
    if (!fs.existsSync(k)) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', k]);
  }
  fs.copyFileSync(`${clientKey}.pub`, path.join(tmp, 'authorized_keys'));
  fs.chmodSync(path.join(tmp, 'authorized_keys'), 0o600);

  const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', '/dev/null', '-p', String(PORT), '-h', hostKey,
    '-o', 'ListenAddress=127.0.0.1', '-o', `AuthorizedKeysFile=${path.join(tmp, 'authorized_keys')}`,
    '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'UsePAM=no',
    '-o', 'StrictModes=no', '-o', `PidFile=${path.join(tmp, 'sshd.pid')}`,
    '-o', 'Subsystem=sftp /usr/libexec/sftp-server'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let sshdLog = '';
  sshd.stderr.on('data', (d) => { sshdLog += d; });

  const sessions = {
    direct: { id: 'direct', host: '127.0.0.1', port: PORT, user, auth: 'key', keyPath: clientKey, jumpId: null },
    viaJump: { id: 'viaJump', host: '127.0.0.1', port: PORT, user, auth: 'key', keyPath: clientKey, jumpId: 'direct' },
    badKey: { id: 'badKey', host: '127.0.0.1', port: PORT, user, auth: 'key', keyPath: hostKey, jumpId: null },
    loop: { id: 'loop', host: '127.0.0.1', port: PORT, user, auth: 'key', keyPath: clientKey, jumpId: 'loop' },
  };
  // ssh-rsa(SHA-1) 호스트 키만 제공하는 구형 서버
  const OLD_PORT = 22625;
  const oldServer = new Server({
    hostKeys: [utils.generateKeyPairSync('rsa', { bits: 2048 }).private],
    algorithms: { serverHostKey: ['ssh-rsa'] },
  }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      for (const ev of ['pty', 'env']) session.on(ev, (ok) => ok && ok());
      session.on('shell', (ok) => { const st = ok(); st.write('OLDSHELL\r\n'); });
    }));
  });
  await new Promise((r) => oldServer.listen(OLD_PORT, '127.0.0.1', r));
  sessions.oldStrict = { id: 'oldStrict', host: '127.0.0.1', port: OLD_PORT, user: 'u', auth: 'password', jumpId: null };
  sessions.oldLegacy = { ...sessions.oldStrict, id: 'oldLegacy', legacy: true };
  // 자동 입력 검증용 서버: 받은 줄을 기록하고, 줄 내용에 맞춰 다음 출력을 돌려준다 (에코 없음).
  const AUTO_PORT = 22626;
  const autoLines = [];
  let autoScript = { banner: '', reply: () => '' };
  const autoServer = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      for (const ev of ['pty', 'env', 'window-change']) session.on(ev, (ok) => ok && ok());
      session.on('shell', (ok) => {
        const st = ok();
        let line = '';
        st.write(autoScript.banner);
        st.on('data', (d) => {
          for (const ch of d.toString()) {
            if (ch !== '\r') { line += ch; continue; }
            autoLines.push(line);
            st.write(autoScript.reply(line, autoLines.length));
            line = '';
          }
        });
      });
    }));
  });
  await new Promise((r) => autoServer.listen(AUTO_PORT, '127.0.0.1', r));
  const auto = (id, steps) => { sessions[id] = { id, host: '127.0.0.1', port: AUTO_PORT, user: 'u', auth: 'password', jumpId: null, steps }; };
  auto('autoOk', [
    { wait: '', send: 'sudo su -' },
    { wait: 'password for', send: 'root-pw', masked: true },
    { wait: '#', send: 'ssh app@target' },
    { wait: "target's password", send: 'target-pw', masked: true },
  ]);
  // 기다릴 문구를 하나도 적지 않은 단계
  auto('autoSimple', [
    { wait: '', send: 'sudo su -' },
    { wait: '', send: 'root-pw', masked: true },
    { wait: '', send: 'ssh app@target' },
    { wait: '', send: 'target-pw', masked: true },
  ]);
  auto('autoBanner', [{ wait: 'password', send: 'never-sent', masked: true }]);
  auto('autoReject', [
    { wait: '', send: 'sudo su -' },
    { wait: 'password', send: 'old-pw', masked: true },
    { wait: 'password', send: 'target-pw', masked: true },
  ]);
  const autoOpen = async (paneId, sessionId) => {
    const seen = { out: '', status: [] };
    autoLines.length = 0;
    await ssh.open(paneId, sessionId, 80, 24, { onStatus: (t) => seen.status.push(t), onData: (d) => { seen.out += d; }, onClose() {} });
    return seen;
  };
  const waitUntil = async (fn, ms = 6000) => {
    for (const t = Date.now(); Date.now() - t < ms && !fn(); ) await new Promise((r) => setTimeout(r, 50));
    return fn();
  };

  const seenKeys = [];
  const opLog = [];
  ssh.init({
    log: (paneId, text) => opLog.push(`${paneId} ${text}`),
    getSession: (id) => sessions[id],
    getLoginSteps: (s) => s.steps || [],
    getSecret: (s, kind) => (kind === 'password' && s.auth === 'password' ? 'x' : null),
    verifyHost: async (s, key) => { seenKeys.push(key.length); return true; },
    prompt: async () => null,
  });

  try {
    await waitPort();

    console.log('1. 직접 접속 + 셸');
    const closedFlag = await shellRun('p1', 'direct', 'echo moba-$((40+2))', 'moba-42');

    // 터미널에서 폴더를 옮기면, 터미널에 아무것도 입력하지 않고 현재 폴더를 읽을 수 있다
    ssh.write('p1', `cd ${path.join(tmp)} && echo moved-$((1+1))\n`);
    let seenCwd = null;
    for (let i = 0; i < 40 && seenCwd !== tmp; i++) { await new Promise((r) => setTimeout(r, 150)); seenCwd = await ssh.cwd('p1'); }
    assert.strictEqual(seenCwd, tmp);
    assert.strictEqual(await ssh.cwd('nope'), null);

    console.log('2. 점프 호스트 경유 접속');
    await shellRun('p2', 'viaJump', 'echo jump-$((1+2))', 'jump-3');
    assert(seenKeys.length >= 3 && seenKeys.every((n) => n > 0), 'host key verifier should be called for every hop');

    console.log('3. 잘못된 키는 인증 실패');
    await assert.rejects(ssh.open('p3', 'badKey', 80, 24, { onStatus() {}, onData() {}, onClose() {} }), /인증에 실패/);

    console.log('4. 순환 점프 설정 거부');
    await assert.rejects(ssh.open('p4', 'loop', 80, 24, { onStatus() {}, onData() {}, onClose() {} }), /순환/);

    console.log('5. SFTP 목록, 업로드, 다운로드, 이름 변경, 삭제');
    const remote = path.join(tmp, 'remote');
    const local = path.join(tmp, 'local');
    const back = path.join(tmp, 'back');
    for (const d of [remote, local, back]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
    fs.mkdirSync(path.join(local, 'dir/sub'), { recursive: true });
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    fs.writeFileSync(path.join(local, 'dir/big.bin'), big);
    fs.writeFileSync(path.join(local, 'dir/sub/한글 파일.txt'), 'hello');
    fs.writeFileSync(path.join(local, 'one.txt'), 'one');

    const jobs = [];
    const notify = (j) => jobs.push(j);
    await sftp.upload('p2', [path.join(local, 'dir'), path.join(local, 'one.txt')], remote, notify, async () => 'overwrite');
    assert.strictEqual(jobs.at(-1).state, 'done', jobs.at(-1).error);
    assert(fs.readFileSync(path.join(remote, 'dir/big.bin')).equals(big));
    assert.strictEqual(fs.readFileSync(path.join(remote, 'dir/sub/한글 파일.txt'), 'utf8'), 'hello');

    const listing = await sftp.list('p2', remote);
    assert.deepStrictEqual(listing.entries.map((e) => [e.name, e.dir]), [['dir', true], ['one.txt', false]]);

    // 같은 이름 건너뛰기
    fs.writeFileSync(path.join(local, 'one.txt'), 'changed');
    await sftp.upload('p2', [path.join(local, 'one.txt')], remote, notify, async () => 'skip');
    assert.strictEqual(fs.readFileSync(path.join(remote, 'one.txt'), 'utf8'), 'one');

    await sftp.download('p2', [path.posix.join(remote, 'dir'), path.posix.join(remote, 'one.txt')], back, notify);
    assert.strictEqual(jobs.at(-1).state, 'done', jobs.at(-1).error);
    assert(fs.readFileSync(path.join(back, 'dir/big.bin')).equals(big));
    assert.strictEqual(fs.readFileSync(path.join(back, 'one.txt'), 'utf8'), 'one');
    // 같은 이름이 있으면 덮어쓰지 않고 새 이름으로 받는다
    await sftp.download('p2', [path.posix.join(remote, 'one.txt')], back, notify);
    assert(fs.existsSync(path.join(back, 'one (1).txt')));

    await sftp.mkdir('p2', path.posix.join(remote, 'newdir'));
    await sftp.rename('p2', path.posix.join(remote, 'one.txt'), path.posix.join(remote, 'two.txt'));
    await sftp.remove('p2', [path.posix.join(remote, 'dir'), path.posix.join(remote, 'two.txt')]);
    assert.deepStrictEqual(fs.readdirSync(remote), ['newdir']);
    await assert.rejects(sftp.remove('p2', ['/']), /삭제할 수 없습니다/);
    // 서버에 보낸 요청이 기록에 남는다
    for (const want of ['p2 subsystem sftp', `p2 put ${path.join(local, 'one.txt')} -> ${path.posix.join(remote, 'one.txt')}`,
      `p2 get ${path.posix.join(remote, 'one.txt')} -> ${path.join(back, 'one.txt')}`, `p2 ls ${remote} (2개)`, `p2 mkdir ${path.posix.join(remote, 'newdir')}`,
      `p2 rename ${path.posix.join(remote, 'one.txt')} -> ${path.posix.join(remote, 'two.txt')}`, `p2 rm ${path.posix.join(remote, 'two.txt')}`,
      `p2 rmdir ${path.posix.join(remote, 'dir')}`, 'p1 exec 터미널 위치 조회 -> ']) {
      assert(opLog.some((l) => l.startsWith(want)), `missing log line: ${want}\n${opLog.slice(-12).join('\n')}`);
    }

    console.log('6. 구형 알고리즘은 기본 차단, 호환 옵션을 켜면 접속');
    await assert.rejects(ssh.open('p5', 'oldStrict', 80, 24, { onStatus() {}, onData() {}, onClose() {} }), /구형 서버 호환/);
    let oldOut = '';
    await ssh.open('p6', 'oldLegacy', 80, 24, { onStatus() {}, onData: (d) => { oldOut += d; }, onClose() {} });
    for (let i = 0; i < 30 && !oldOut.includes('OLDSHELL'); i++) await new Promise((r) => setTimeout(r, 100));
    assert(oldOut.includes('OLDSHELL'));

    console.log('7. 접속 후 자동 입력: root 전환 뒤 다른 서버로 접속');
    autoScript = {
      banner: 'Last login: today\r\n$ ',
      reply: (line) => ({
        'sudo su -': '\r\n[sudo] password for u: ',
        'root-pw': '\r\n# ',
        // 명령 에코에 다음 단계의 문구가 들어 있어도, 줄이 끝난 뒤의 프롬프트에만 반응해야 한다.
        'ssh app@target': "ssh app@target's password check\r\napp@target's password: ",
        'target-pw': '\r\nTARGET-OK\r\n$ ',
      }[line] || ''),
    };
    const okRun = await autoOpen('a1', 'autoOk');
    assert(await waitUntil(() => okRun.out.includes('TARGET-OK')), `auto login did not finish: ${JSON.stringify(autoLines)}`);
    assert.deepStrictEqual(autoLines, ['sudo su -', 'root-pw', 'ssh app@target', 'target-pw']);
    assert.deepStrictEqual(okRun.status.filter((t) => t.includes('자동 입력')), []);

    const simpleRun = await autoOpen('a1', 'autoSimple');
    assert(await waitUntil(() => simpleRun.out.includes('TARGET-OK')), `auto login without wait text did not finish: ${JSON.stringify(autoLines)}`);
    assert.deepStrictEqual(autoLines, ['sudo su -', 'root-pw', 'ssh app@target', 'target-pw']);
    // 비밀번호를 묻지 않으면(셸 프롬프트가 바로 나오면) 비밀값을 셸에 입력하지 않는다
    autoScript = { banner: '$ ', reply: () => '\r\n[root@bastion ~]# ' };
    await autoOpen('a1', 'autoSimple');
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepStrictEqual(autoLines, ['sudo su -']);

    console.log('8. 자동 입력: 배너 속 문구에는 비밀값을 보내지 않고, 직접 입력하면 중단');
    autoScript = { banner: 'Notice: your password: expires soon\r\n$ ', reply: () => '\r\n$ ' };
    const bannerRun = await autoOpen('a2', 'autoBanner');
    await new Promise((r) => setTimeout(r, 1200));
    assert.deepStrictEqual(autoLines, []);
    ssh.write('a2', '\x1b[12;1R'); // 터미널의 자동 응답은 사용자 입력으로 치지 않는다
    assert.deepStrictEqual(bannerRun.status.filter((t) => t.includes('중단')), []);
    ssh.write('a2', 'ls\r');
    assert(bannerRun.status.some((t) => t.includes('직접 입력')), 'typing must stop the remaining steps');
    await waitUntil(() => autoLines.length > 0);
    await new Promise((r) => setTimeout(r, 800));
    assert(!autoLines.join('|').includes('never-sent'));

    console.log('9. 자동 입력: 비밀값이 거부되면 다음 비밀값을 보내지 않는다');
    autoScript = {
      banner: '$ ',
      reply: (line) => (line === 'sudo su -' ? '\r\n[sudo] password for u: ' : '\r\nSorry, try again.\r\n[sudo] password for u: '),
    };
    const rejectRun = await autoOpen('a3', 'autoReject');
    assert(await waitUntil(() => rejectRun.status.some((t) => t.includes('거부'))), `no reject notice: ${JSON.stringify(rejectRun.status)}`);
    await new Promise((r) => setTimeout(r, 800));
    assert.deepStrictEqual(autoLines, ['sudo su -', 'old-pw']);

    console.log('10. 닫기');
    ssh.close('p1');
    assert.strictEqual(closedFlag(), false, 'user-initiated close must not fire onClose');
    await assert.rejects(sftp.list('p1', '.'), /연결되지 않은/);
    ssh.closeAll();
    console.log('\nALL OK');
  } catch (e) {
    console.error('\nFAILED:', e.message);
    if (sshdLog) console.error('--- sshd log ---\n' + sshdLog.slice(-1500));
    process.exitCode = 1;
  } finally {
    ssh.closeAll();
    sshd.kill();
    oldServer.close();
    autoServer.close();
  }
})();

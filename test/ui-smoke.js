'use strict';
// 실제 앱을 임시 설정 폴더로 띄워 화면 동작 전체를 확인한다.
// - 임시 OpenSSH sshd: 키 인증, 점프, SFTP
// - ssh2 테스트 서버: 비밀번호 인증, OTP(keyboard-interactive)
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server, utils } = require('ssh2');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, 'tmp');
const SSHD_PORT = 22623;
const PW_PORT = 22624;

fs.rmSync(tmp, { recursive: true, force: true });
for (const d of ['userdata', 'remote', 'back', 'local/dropdir']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
fs.writeFileSync(path.join(tmp, 'local/drop.txt'), 'dropped');
// 이전 버전의 평문 설정 파일: 첫 실행 때 암호화 파일로 옮겨지고 지워져야 한다.
fs.writeFileSync(path.join(tmp, 'userdata/sessions.json'), JSON.stringify({
  sessions: [{ id: 'old-1', name: 'legacy-migrated', host: '192.0.2.1', port: 22, user: 'old', auth: 'agent', folder: '', jumpId: null, secret: {} }],
}));
fs.writeFileSync(path.join(tmp, 'local/dropdir/in.txt'), 'inner');

const hostKey = path.join(tmp, 'host_key');
const clientKey = path.join(tmp, 'client_key');
for (const k of [hostKey, clientKey]) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', k]);
fs.copyFileSync(`${clientKey}.pub`, path.join(tmp, 'authorized_keys'));
fs.chmodSync(path.join(tmp, 'authorized_keys'), 0o600);

const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', '/dev/null', '-p', String(SSHD_PORT), '-h', hostKey,
  '-o', 'ListenAddress=127.0.0.1', '-o', `AuthorizedKeysFile=${path.join(tmp, 'authorized_keys')}`,
  '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'UsePAM=no',
  '-o', 'StrictModes=no', '-o', `PidFile=${path.join(tmp, 'sshd.pid')}`,
  '-o', 'Subsystem=sftp /usr/libexec/sftp-server'], { stdio: 'ignore' });

const pwServer = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
  let user = '';
  client.on('error', () => {});
  client.on('authentication', (ctx) => {
    user = ctx.username;
    if (user === 'otp') {
      if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
      return ctx.prompt([{ prompt: 'Verification code: ', echo: true }], (answers) => (answers[0] === '123456' ? ctx.accept() : ctx.reject()));
    }
    if (ctx.method === 'password' && ctx.password === 'pw-secret') return ctx.accept();
    return ctx.reject(['password']);
  });
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept();
      for (const ev of ['pty', 'window-change', 'env']) session.on(ev, (ok) => ok && ok());
      session.on('shell', (ok) => {
        const stream = ok();
        stream.write(`PWSHELL ${user}\r\n$ `);
        stream.on('data', (d) => {
          stream.write(d);
          if (d.includes('\r')) stream.write('\n$ ');
        });
      });
    });
  });
});

const EXPECT = {
  sessions: 10, plaintextInFile: false, legacyFileRemoved: true, legacyMigrated: true, pasteCancelled: true, pasteConfirmed: true, rendererSeesSecret: false, hasPasswordFlag: true,
  jumpCycleRejected: true, devReady: true, hostKeyDialogs: 1, broadcast: true, soloOnlyOne: 1, editKeys: true, sftpOpenByDefault: true, sftpCd: true,
  dropUpload: true, download: true, followCwd: true, followOff: true, followBackOn: true, opLog: true, snippetDefaults: true, snippetNeedsFile: true, snippetControlChar: true, snippetNotRun: true, snippetRun: true, pwSaved: true, pwBad: true, pwAsk: true, pwAskRemembered: true, otp: true,
  hostKeyChangedBlocked: true, clearPassword: true, stepSecretHidden: true, stepRejected: true, stepDialog: true, autoSteps: true, closePane: true, closeConfirm: true,
  autoCopy: true, paneMove: true, fontSize: true, clearKey: true, tabCycle: true, findSession: true,
};

pwServer.listen(PW_PORT, '127.0.0.1', () => {
  const out = path.join(tmp, 'result.json');
  const cfg = { tmp, out, userData: path.join(tmp, 'userdata'), sshdPort: SSHD_PORT, pwPort: PW_PORT, user: os.userInfo().username, clientKey };
  const child = spawn(path.join(root, 'node_modules/.bin/electron'), [path.join(__dirname, 'smoke-main.js')], {
    env: { ...process.env, SMOKE_CFG: JSON.stringify(cfg) }, stdio: ['ignore', 'inherit', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const killer = setTimeout(() => child.kill('SIGKILL'), 120000);
  child.on('exit', () => {
    clearTimeout(killer);
    sshd.kill();
    pwServer.close();
    let failed = [];
    if (!fs.existsSync(out)) {
      console.log('결과 파일이 없습니다 (앱이 시간 안에 끝나지 않음)');
      failed = ['timeout'];
    } else {
      const R = JSON.parse(fs.readFileSync(out, 'utf8'));
      if (R.error) { console.log(R.error); failed = ['error']; }
      for (const [k, v] of Object.entries(EXPECT)) {
        const ok = R[k] === v;
        if (!ok) failed.push(k);
        console.log(`${ok ? 'OK' : 'NG'}  ${k} = ${JSON.stringify(R[k])}`);
      }
      console.log(`    pwAskTitle = ${JSON.stringify(R.pwAskTitle)}`);
      console.log(`    otpTitle = ${JSON.stringify(R.otpTitle)}`);
      if (R.rendererErrors?.length) { failed.push('rendererErrors'); console.log('NG  rendererErrors', R.rendererErrors); }
    }
    const uncaught = stderr.split('\n').filter((l) => /uncaught|TypeError|ReferenceError/i.test(l));
    if (uncaught.length) { failed.push('mainErrors'); console.log(uncaught.join('\n')); }
    console.log(failed.length ? `\nFAILED: ${failed.join(', ')}` : '\nALL OK');
    process.exit(failed.length ? 1 : 0);
  });
});

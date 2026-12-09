'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Client, utils } = require('ssh2');

// log(paneId, text): 앱이 서버에 보낸 요청(SFTP 동작, 위치 조회 명령)을 화면의 기록 창에 남긴다. 디스크에는 쓰지 않는다.
// deps: { log(paneId, text) (선택), getSession(id), getSecret(session, kind), getLoginSteps(session) -> [{ wait, send, masked }], verifyHost(session, keyBuffer) -> Promise<bool>, prompt(text, secret) -> Promise<string|null> }
let deps = null;
const conns = new Map();

function init(d) {
  deps = d;
}

function log(paneId, text) {
  deps.log?.(paneId, text);
}

const expand = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

const NET_ERRORS = {
  ECONNREFUSED: '연결이 거부되었습니다 (포트를 확인하세요)',
  ENOTFOUND: '호스트를 찾을 수 없습니다',
  EAI_AGAIN: '호스트 이름을 확인할 수 없습니다 (DNS)',
  EHOSTUNREACH: '호스트에 도달할 수 없습니다',
  ENETUNREACH: '네트워크에 연결할 수 없습니다',
  ETIMEDOUT: '연결 시간이 초과되었습니다',
  ECONNRESET: '상대가 연결을 끊었습니다',
};

// 바깥쪽 점프 호스트부터 최종 대상까지 순서대로 돌려준다.
function buildChain(sessionId) {
  const chain = [];
  const seen = new Set();
  for (let id = sessionId; id; ) {
    if (seen.has(id)) throw new Error('점프 호스트 설정이 순환합니다');
    seen.add(id);
    const s = deps.getSession(id);
    if (!s) throw new Error('세션을 찾을 수 없습니다');
    chain.unshift(s);
    id = s.jumpId;
  }
  return chain;
}

// 접속할 때 물어본 값은 앱이 켜져 있는 동안만 메모리에 두어, 같은 세션을 여러 창으로 열 때 다시 묻지 않는다.
const remembered = new Map();
const asking = new Map();
function askSecret(key, text) {
  if (remembered.has(key)) return Promise.resolve(remembered.get(key));
  if (!asking.has(key)) {
    asking.set(key, Promise.resolve(deps.prompt(text, true)).finally(() => asking.delete(key)));
  }
  return asking.get(key);
}

function defaultKey() {
  for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
    try {
      const data = fs.readFileSync(path.join(os.homedir(), '.ssh', name));
      if (!(utils.parseKey(data) instanceof Error)) return data;
    } catch {}
  }
  return null;
}

// 구형 알고리즘(SHA-1 기반)은 세션에서 "구형 서버 호환"을 켠 경우에만 허용한다.
const STRICT_ALGORITHMS = {
  serverHostKey: { remove: ['ssh-rsa'] },
  hmac: { remove: ['hmac-sha1', 'hmac-sha1-etm@openssh.com'] },
};

// -> { cfg, memo: [key, value] | null }
async function authConfig(s) {
  const label = `${s.user}@${s.host}`;
  if (s.auth === 'agent') {
    const cfg = {};
    if (process.env.SSH_AUTH_SOCK) cfg.agent = process.env.SSH_AUTH_SOCK;
    const key = defaultKey();
    if (key) cfg.privateKey = key;
    if (!cfg.agent && !cfg.privateKey) throw new Error('SSH agent 도, ~/.ssh 의 기본 키도 찾을 수 없습니다');
    return { cfg, memo: null };
  }
  if (s.auth === 'key') {
    if (!s.keyPath) throw new Error(`${label}: 키 파일 경로가 없습니다`);
    let privateKey;
    try {
      privateKey = fs.readFileSync(expand(s.keyPath));
    } catch (e) {
      throw new Error(`키 파일을 열 수 없습니다: ${s.keyPath} (${e.code || e.message})`);
    }
    let passphrase = deps.getSecret(s, 'passphrase') || undefined;
    let memo = null;
    let parsed = utils.parseKey(privateKey, passphrase);
    if (parsed instanceof Error && !passphrase && /passphrase|encrypted/i.test(parsed.message)) {
      const key = `${s.id}:passphrase`;
      passphrase = await askSecret(key, `${label} 키 암호(passphrase)`);
      if (passphrase == null) throw new Error('취소되었습니다');
      parsed = utils.parseKey(privateKey, passphrase);
      if (parsed instanceof Error) remembered.delete(key);
      else memo = [key, passphrase];
    }
    if (parsed instanceof Error) throw new Error(`키 파일을 읽을 수 없습니다: ${parsed.message}`);
    return { cfg: { privateKey, passphrase }, memo };
  }
  let password = deps.getSecret(s, 'password');
  let memo = null;
  if (password == null) {
    const key = `${s.id}:password`;
    password = await askSecret(key, `${label} 비밀번호`);
    if (password == null) throw new Error('취소되었습니다');
    memo = [key, password];
  }
  return { cfg: { password }, memo };
}

function tcpConnect(host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }, 15000);
    sock.on('error', () => {}); // ssh2 가 리스너를 붙이기 전의 오류로 프로세스가 죽지 않게 한다
    sock.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.setNoDelay(true);
      resolve(sock);
    });
  });
}

async function connectOne(s, viaSock) {
  const label = `${s.user}@${s.host}`;
  const { cfg: auth, memo } = await authConfig(s);
  let sock = viaSock;
  if (!sock) {
    try {
      sock = await tcpConnect(s.host, s.port);
    } catch (e) {
      throw new Error(`${s.host}:${s.port} ${NET_ERRORS[e.code] || e.message}`);
    }
  }
  return new Promise((resolve, reject) => {
    const c = new Client();
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      c.end();
      if (!viaSock) sock.destroy();
      let msg = NET_ERRORS[e.code] || e.message;
      if (/All configured authentication methods failed/i.test(e.message)) {
        msg = '인증에 실패했습니다';
        if (memo) remembered.delete(memo[0]);
      } else if (/Timed out while waiting for handshake/i.test(e.message)) {
        msg = '응답 시간이 초과되었습니다';
      } else if (/no matching/i.test(e.message) && !s.legacy) {
        msg = `${e.message}\r\n서버가 구형 알고리즘만 지원하는 것 같습니다. 세션 편집에서 "구형 서버 호환"을 켜면 접속할 수 있습니다`;
      }
      reject(new Error(`${label}: ${msg}`));
    };
    c.on('ready', () => {
      settled = true;
      if (memo) remembered.set(memo[0], memo[1]);
      resolve(c);
    });
    c.on('error', fail);
    c.on('close', () => fail(new Error('연결이 닫혔습니다')));
    c.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
      (async () => {
        const answers = [];
        for (const p of prompts) {
          if (auth.password != null && /pass|암호/i.test(p.prompt)) answers.push(auth.password);
          else answers.push((await deps.prompt(`${label}: ${p.prompt}`, !p.echo)) ?? '');
        }
        finish(answers);
      })().catch(() => finish([]));
    });
    try {
      c.connect({
        sock,
        username: s.user,
        // 호스트 키 확인이나 OTP 입력을 기다리는 시간도 포함되므로 넉넉히 둔다. TCP 연결 자체는 위에서 15초로 제한한다.
        readyTimeout: 120000,
        keepaliveInterval: 30000,
        keepaliveCountMax: 3,
        tryKeyboard: true,
        algorithms: s.legacy ? undefined : STRICT_ALGORITHMS,
        hostVerifier: (key, verify) => {
          deps.verifyHost(s, key).then(verify, () => verify(false));
        },
        ...auth,
      });
    } catch (e) {
      fail(e);
    }
  });
}

// ---- 접속 후 자동 입력 ----
// 셸이 열린 뒤 단계별로 한 줄씩 입력한다. 기다릴 문구는 출력의 마지막 줄에서만 찾고,
// 출력이 잠깐 멈춘 뒤에 보낸다 (방금 보낸 명령의 에코나 배너 속 문구에 반응해 비밀값을 보내지 않기 위해서다).
// 기다릴 문구가 없는 단계: 명령은 출력이 멈추면 보내고, 비밀값은 마지막 줄이 입력 요청처럼 콜론으로 끝날 때만 보낸다
// (비밀번호를 묻지 않았는데 보내면 셸에 그대로 찍히고 명령 기록에 남는다).
const ASKING = /[:\uff1a]$/;
const STEP_TIMEOUT = 30000;
const STEP_QUIET = 400;
const STEP_REJECT_WATCH = 10000; // 마지막 비밀값을 보낸 뒤 거부 여부를 지켜보는 시간
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
// 터미널이 서버 질의에 스스로 답하는 응답(커서 위치, 장치 속성, 포커스)은 사용자 입력으로 치지 않는다.
const TERM_REPLY = /^(?:\x1b\[[?>]?[\d;]*[cRn]|\x1b\[[IO]|\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

function runSteps(entry, steps, cb) {
  let buf = '';
  let fresh = false; // 이번 단계를 기다리기 시작한 뒤 출력이 있었는지
  let stopped = false;
  let sentAll = false; // 모든 단계를 보내고 마지막 비밀값의 거부 여부만 지켜보는 중
  let wake = () => {};
  const say = (text) => cb.onStatus(`\r\n\x1b[33m[자동 입력] ${text}`);
  const auto = {
    feed(d) {
      buf = (buf + d.toString()).slice(-4000);
      fresh = true;
      wake();
    },
    stop(reason) {
      if (stopped) return;
      stopped = true;
      if (reason && !sentAll) say(reason);
      wake();
    },
  };
  entry.auto = auto;

  const lastLine = () => buf.replace(ANSI, '').split(/[\r\n]/).pop().trim().toLowerCase();
  // 비밀값을 보낸 직후 같은 프롬프트 줄이 그대로 다시 나오면 값이 거부된 것으로 본다 (틀린 값을 다음 단계에서 또 보내 계정이 잠기지 않게 한다).
  let asked = '';
  const matches = (step, line) => {
    if (step.wait) return line.includes(step.wait.toLowerCase());
    return step.masked ? ASKING.test(line) : fresh;
  };
  // step 이 없으면 거부 여부만 지켜본다.
  const waitFor = (step, limit) => new Promise((resolve) => {
    let quiet = null;
    const finish = (result) => {
      clearTimeout(deadline);
      clearTimeout(quiet);
      wake = () => {};
      resolve(result);
    };
    const deadline = setTimeout(() => finish('timeout'), limit);
    wake = () => {
      clearTimeout(quiet);
      if (stopped || entry.closed) return finish('stopped');
      const line = lastLine();
      if (asked && line === asked) quiet = setTimeout(() => finish('rejected'), STEP_QUIET);
      else if (step && matches(step, line)) quiet = setTimeout(() => finish('ok'), STEP_QUIET);
    };
    wake();
  });

  (async () => {
    for (let i = 0; i <= steps.length; i++) {
      const step = steps[i];
      sentAll = !step;
      if (sentAll && !asked) return;
      const result = await waitFor(step, step ? STEP_TIMEOUT : STEP_REJECT_WATCH);
      if (result === 'stopped') return;
      if (result === 'rejected') {
        say(`${i}단계의 비밀값이 거부된 것 같습니다 (같은 입력 요청이 다시 나왔습니다). 남은 단계를 중단했습니다. 값이 바뀌었다면 세션 편집에서 고치세요`);
        return;
      }
      if (!step) return;
      if (result === 'timeout') {
        const what = step.wait ? `마지막 줄에 "${step.wait}" 문구가` : step.masked ? '비밀값을 묻는 입력 요청(콜론으로 끝나는 줄)이' : '출력이';
        say(`${i + 1}단계 중단: ${what} ${STEP_TIMEOUT / 1000}초 안에 나오지 않았습니다`);
        return;
      }
      if (step.send == null) {
        say(`${i + 1}단계 중단: 저장된 비밀값을 읽을 수 없습니다`);
        return;
      }
      asked = step.masked ? lastLine() : '';
      buf = '';
      fresh = false;
      entry.stream.write(`${step.send}\r`);
    }
  })().finally(() => {
    stopped = true;
    if (entry.auto === auto) entry.auto = null;
  });
}

function teardown(entry) {
  entry.closed = true;
  entry.auto?.stop();
  for (const c of [...entry.clients].reverse()) {
    try {
      c.end();
    } catch {}
  }
}

async function open(paneId, sessionId, cols, rows, cb) {
  close(paneId);
  const entry = { clients: [], stream: null, sftp: null, auto: null, closed: false };
  conns.set(paneId, entry);
  try {
    const chain = buildChain(sessionId);
    let sock;
    for (let i = 0; i < chain.length; i++) {
      const s = chain[i];
      const last = i === chain.length - 1;
      cb.onStatus(`${last ? '' : '[점프] '}${s.user}@${s.host}:${s.port} 연결 중...`);
      const c = await connectOne(s, sock);
      if (entry.closed) {
        c.end();
        throw new Error('취소되었습니다');
      }
      entry.clients.push(c);
      if (!last) {
        const n = chain[i + 1];
        sock = await new Promise((res, rej) =>
          c.forwardOut('127.0.0.1', 0, n.host, n.port, (e, st) => (e ? rej(new Error(`점프 실패 (${n.host}:${n.port}): ${e.message}`)) : res(st))));
      }
    }
    const client = entry.clients.at(-1);
    const env = { LANG: process.env.LANG || 'en_US.UTF-8' };
    const stream = await new Promise((res, rej) =>
      client.shell({ term: 'xterm-256color', cols, rows }, { env }, (e, st) => (e ? rej(e) : res(st))));
    if (entry.closed) throw new Error('취소되었습니다');
    entry.stream = stream;
    const end = () => {
      if (entry.closed) return;
      teardown(entry);
      if (conns.get(paneId) === entry) conns.delete(paneId);
      cb.onClose();
    };
    const steps = deps.getLoginSteps(chain.at(-1));
    if (steps.length) runSteps(entry, steps, cb);
    const onData = (d) => {
      cb.onData(d);
      entry.auto?.feed(d);
    };
    stream.on('data', onData);
    stream.stderr.on('data', onData);
    stream.on('close', end);
    for (const c of entry.clients) c.on('close', end);
  } catch (e) {
    teardown(entry);
    if (conns.get(paneId) === entry) conns.delete(paneId);
    throw e;
  }
}

function write(paneId, data) {
  const entry = conns.get(paneId);
  if (!entry?.stream) return;
  // 사용자가 직접 입력하기 시작하면 남은 자동 입력은 하지 않는다.
  if (entry.auto && !TERM_REPLY.test(data.toString('latin1'))) entry.auto.stop('직접 입력이 있어 남은 단계를 중단했습니다');
  entry.stream.write(data);
}

function resize(paneId, cols, rows) {
  conns.get(paneId)?.stream?.setWindow(rows, cols, 0, 0);
}

function close(paneId) {
  const entry = conns.get(paneId);
  if (!entry) return;
  conns.delete(paneId);
  teardown(entry);
}

function closeAll() {
  for (const id of [...conns.keys()]) close(id);
}

// ---- 터미널의 현재 폴더 ----
// 같은 접속의 별도 명령 통로에서, 터미널 셸(또는 그 위에서 실행 중인 프로그램)의 작업 폴더를 읽는다.
// 터미널에는 아무것도 입력하지 않는다. 읽을 수 없으면(다른 계정으로 전환한 경우 등) null.
const CWD_SCRIPT = [
  't=$(ps -A -o pid=,ppid=,tty= 2>/dev/null | while read a b c; do if [ "$b" = "$PPID" ] && [ "$c" != "?" ] && [ "$c" != "??" ]; then echo "$a"; break; fi; done)',
  '[ -n "$t" ] || exit 1',
  'f=$(ps -o tpgid= -p "$t" 2>/dev/null | tr -d " ")',
  'for p in $f $t; do',
  '  d=$(readlink "/proc/$p/cwd" 2>/dev/null)',
  '  [ -n "$d" ] || d=$(lsof -a -d cwd -p "$p" -Fn 2>/dev/null | sed -n "s/^n//p" | head -n 1)',
  '  if [ -n "$d" ]; then printf "%s\\n" "$d"; exit 0; fi',
  'done',
  'exit 1',
].join('\n');

function cwd(paneId) {
  const entry = conns.get(paneId);
  if (!entry?.stream) return Promise.resolve(null);
  entry.cwd ||= new Promise((resolve) => {
    let out = '';
    let stream = null;
    const timer = setTimeout(() => { stream?.close(); resolve(null); }, 5000);
    // 명령 전문은 창마다 처음 한 번만 남기고, 그 뒤로는 결과만 남긴다.
    if (!entry.cwdLogged) {
      entry.cwdLogged = true;
      log(paneId, `exec (터미널 위치 조회에 쓰는 명령 전문)\n${CWD_SCRIPT.split('\n').map((l) => `    ${l}`).join('\n')}`);
    }
    entry.clients.at(-1).exec(`exec /bin/sh -c '${CWD_SCRIPT}'`, (e, st) => {
      if (e) { clearTimeout(timer); log(paneId, `exec 터미널 위치 조회 -> 실패: ${e.message}`); return resolve(null); }
      stream = st;
      st.on('data', (d) => { out += d; });
      st.stderr.on('data', () => {});
      st.on('close', () => {
        clearTimeout(timer);
        const dir = out.split('\n')[0];
        const ok = dir.startsWith('/') && dir.length < 4096;
        // Enter 마다 조회하므로, 결과가 바뀌었을 때만 기록한다.
        const seen = ok ? dir : '알 수 없음';
        if (seen !== entry.cwdSeen) log(paneId, `exec 터미널 위치 조회 -> ${seen}`);
        entry.cwdSeen = seen;
        resolve(ok ? dir : null);
      });
    });
  }).finally(() => { entry.cwd = null; });
  return entry.cwd;
}

const count = () => [...conns.values()].filter((e) => e.stream).length;

function getSftp(paneId) {
  const entry = conns.get(paneId);
  if (!entry?.stream) return Promise.reject(new Error('연결되지 않은 세션입니다'));
  if (!entry.sftp) log(paneId, 'subsystem sftp (SFTP 통로 열기)');
  entry.sftp ||= new Promise((res, rej) => entry.clients.at(-1).sftp((e, s) => (e ? rej(e) : res(s)))).catch((e) => {
    entry.sftp = null;
    throw new Error(`SFTP를 열 수 없습니다: ${e.message}`);
  });
  return entry.sftp;
}

module.exports = { init, open, write, resize, close, closeAll, count, getSftp, cwd, log };

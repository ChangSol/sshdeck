'use strict';
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 세션 목록(호스트, 사용자명, 호스트 키 지문 포함) 전체를 macOS Keychain 키로 암호화해 저장한다.
let data = null;
const file = () => path.join(app.getPath('userData'), 'sessions.enc');
const legacyFile = () => path.join(app.getPath('userData'), 'sessions.json'); // 0.1.0 의 평문 파일

function requireEncryption() {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('이 Mac에서 Keychain 암호화를 쓸 수 없습니다');
}

// 자주 쓰는 명령의 처음 예시. 한 번 채운 뒤에는 사용자가 고치거나 지운 대로 둔다.
// {file}: SFTP 패널에서 고른 파일, {dir}: SFTP 패널의 현재 폴더
const DEFAULT_SNIPPETS = [
  { name: '다른 서버로 파일 보내기', command: 'scp {file} 사용자@서버:/경로/' },
  { name: '다른 서버로 폴더 보내기', command: 'scp -r {file} 사용자@서버:/경로/' },
  { name: '다른 서버에서 파일 가져오기', command: 'scp 사용자@서버:/경로/파일 {dir}/' },
  { name: '폴더 동기화 (rsync)', command: 'rsync -avz --progress {file} 사용자@서버:/경로/' },
  { name: '디스크 사용량', command: 'df -h' },
];

function normalize(d) {
  d.sessions ||= [];
  d.folders ||= [];
  d.knownHosts ||= {};
  if (!Array.isArray(d.snippets)) d.snippets = DEFAULT_SNIPPETS.map((s) => ({ id: crypto.randomUUID(), ...s }));
  return d;
}

// 읽을 수 없으면 예외를 던진다. 빈 상태로 시작해 기존 파일을 덮어쓰는 일이 없게 하기 위해서다.
function load() {
  if (data) return data;
  requireEncryption();
  const f = file();
  if (fs.existsSync(f)) {
    try {
      data = normalize(JSON.parse(safeStorage.decryptString(fs.readFileSync(f))));
    } catch (e) {
      throw new Error(`저장된 세션 파일을 복호화할 수 없습니다 (${e.message})`);
    }
    return data;
  }
  const old = legacyFile();
  if (fs.existsSync(old)) {
    data = normalize(JSON.parse(fs.readFileSync(old, 'utf8')));
    save();
    fs.unlinkSync(old);
    return data;
  }
  data = normalize({});
  return data;
}

function save() {
  requireEncryption();
  const f = file();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(data)), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

// 복호화할 수 없는 파일을 옆으로 옮겨 두고 빈 상태로 시작한다.
function resetWithBackup() {
  const stamp = Date.now();
  for (const f of [file(), legacyFile()]) if (fs.existsSync(f)) fs.renameSync(f, `${f}.unreadable-${stamp}`);
  data = normalize({});
}

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const normFolder = (p) => String(p ?? '').split('/').map((s) => s.trim()).filter(Boolean).join('/');

function enc(plain) {
  requireEncryption();
  return safeStorage.encryptString(plain).toString('base64');
}

function getSecret(session, kind) {
  const v = session?.secret?.[kind];
  if (!v) return null;
  try {
    return safeStorage.decryptString(Buffer.from(v, 'base64'));
  } catch {
    return null;
  }
}

// 접속 후 자동 입력 단계. 비밀값은 암호화해 enc 에 두고, 값을 비워 보내면 같은 id 의 기존 값을 유지한다.
const MAX_STEPS = 20;
function normSteps(input, prev) {
  if (!Array.isArray(input)) return prev?.steps || [];
  if (input.length > MAX_STEPS) throw new Error(`자동 입력은 ${MAX_STEPS}단계까지 넣을 수 있습니다`);
  const out = [];
  for (const raw of input) {
    const old = prev?.steps?.find((p) => p.id === raw?.id);
    const send = String(raw?.send ?? '').replace(/[\r\n]+/g, '').slice(0, 2000);
    const step = { id: old ? old.id : crypto.randomUUID(), wait: str(raw?.wait, 200), send: '', masked: !!raw?.masked };
    if (step.masked) {
      if (send) step.enc = enc(send);
      else if (old?.masked && old.enc) step.enc = old.enc;
      else throw new Error('비밀값 단계에 보낼 값을 입력하세요');
    } else {
      if (!step.wait && !send) continue;
      step.send = send;
    }
    out.push(step);
  }
  return out;
}

// -> [{ wait, send, masked }]. 복호화할 수 없는 비밀값은 send 가 null 이다.
function getLoginSteps(session) {
  return (session?.steps || []).map((st) => {
    if (!st.masked) return { wait: st.wait, send: st.send, masked: false };
    let send = null;
    try {
      send = safeStorage.decryptString(Buffer.from(st.enc, 'base64'));
    } catch {}
    return { wait: st.wait, send, masked: true };
  });
}

function allFolders() {
  const d = load();
  const set = new Set();
  for (const f of [...d.folders, ...d.sessions.map((s) => s.folder)]) {
    const parts = normFolder(f).split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join('/'));
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function publicState() {
  const d = load();
  return {
    sessions: d.sessions.map(({ secret, steps, ...s }) => ({
      ...s,
      hasPassword: !!secret?.password,
      hasPassphrase: !!secret?.passphrase,
      steps: (steps || []).map(({ enc: saved, ...st }) => ({ ...st, hasValue: !!saved })),
    })),
    folders: allFolders(),
    snippets: d.snippets,
  };
}

const getSession = (id) => load().sessions.find((s) => s.id === id) || null;

function saveSession(input) {
  const d = load();
  const prev = input.id ? getSession(input.id) : null;
  const s = {
    id: prev ? prev.id : crypto.randomUUID(),
    name: str(input.name, 100),
    host: str(input.host, 255),
    port: Number(input.port) || 22,
    user: str(input.user, 100),
    auth: ['password', 'key', 'agent'].includes(input.auth) ? input.auth : 'password',
    keyPath: str(input.keyPath, 1024),
    folder: normFolder(input.folder),
    jumpId: input.jumpId || null,
    legacy: !!input.legacy,
    secret: { ...(prev?.secret || {}) },
    steps: normSteps(input.steps, prev),
  };
  if (!s.host) throw new Error('호스트를 입력하세요');
  if (!s.user) throw new Error('사용자를 입력하세요');
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error('포트는 1~65535 사이여야 합니다');
  if (s.auth === 'key' && !s.keyPath) throw new Error('키 파일을 지정하세요');
  if (!s.name) s.name = s.host;

  if (s.jumpId) {
    for (let id = s.jumpId, n = 0; id; n++) {
      if (id === s.id || n > 20) throw new Error('점프 호스트 설정이 순환합니다');
      const j = getSession(id);
      if (!j) throw new Error('점프 호스트 세션을 찾을 수 없습니다');
      id = j.jumpId;
    }
  }

  if (typeof input.password === 'string' && input.password !== '') s.secret.password = enc(input.password);
  if (input.clearPassword) delete s.secret.password;
  if (typeof input.passphrase === 'string' && input.passphrase !== '') s.secret.passphrase = enc(input.passphrase);
  if (input.clearPassphrase) delete s.secret.passphrase;

  if (prev) d.sessions[d.sessions.indexOf(prev)] = s;
  else d.sessions.push(s);
  save();
  return s;
}

function duplicateSession(id) {
  const d = load();
  const src = getSession(id);
  if (!src) throw new Error('세션을 찾을 수 없습니다');
  d.sessions.push({ ...src, secret: { ...src.secret }, steps: (src.steps || []).map((st) => ({ ...st })), id: crypto.randomUUID(), name: `${src.name} (복사)` });
  save();
}

function deleteSession(id) {
  const d = load();
  d.sessions = d.sessions.filter((s) => s.id !== id);
  for (const s of d.sessions) if (s.jumpId === id) s.jumpId = null;
  save();
}

function addFolder(p) {
  const d = load();
  const f = normFolder(p);
  if (!f) throw new Error('폴더 이름을 입력하세요');
  if (!d.folders.includes(f)) d.folders.push(f);
  save();
}

// 폴더와 하위 폴더를 지우고, 안에 있던 세션은 상위 폴더로 옮긴다.
function deleteFolder(p) {
  const d = load();
  const f = normFolder(p);
  if (!f) return;
  const parent = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
  const inside = (x) => x === f || String(x || '').startsWith(`${f}/`);
  d.folders = d.folders.filter((x) => !inside(x));
  for (const s of d.sessions) if (inside(s.folder)) s.folder = parent;
  save();
}

// ---- 자주 쓰는 명령 ----
const MAX_SNIPPETS = 100;
function saveSnippet(input) {
  const d = load();
  const prev = d.snippets.find((s) => s.id === input?.id);
  const command = String(input?.command ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 2000);
  if (!command) throw new Error('명령을 입력하세요');
  const sn = { id: prev ? prev.id : crypto.randomUUID(), name: str(input.name, 60) || command.slice(0, 40), command };
  if (prev) d.snippets[d.snippets.indexOf(prev)] = sn;
  else if (d.snippets.length >= MAX_SNIPPETS) throw new Error(`명령은 ${MAX_SNIPPETS}개까지 저장할 수 있습니다`);
  else d.snippets.push(sn);
  save();
}

function deleteSnippet(id) {
  const d = load();
  d.snippets = d.snippets.filter((s) => s.id !== id);
  save();
}

const getSnippet = (id) => load().snippets.find((s) => s.id === id) || null;

const getKnownHost = (id) => load().knownHosts[id] || null;
function setKnownHost(id, fp) {
  load().knownHosts[id] = fp;
  save();
}

module.exports = {
  load, resetWithBackup, publicState, getSession, getSecret, getLoginSteps, saveSession, duplicateSession, deleteSession,
  addFolder, deleteFolder, saveSnippet, deleteSnippet, getSnippet, getKnownHost, setKnownHost,
};

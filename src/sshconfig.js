'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const expand = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
const globRe = (pat) => new RegExp(`^${pat.replace(/[.+^$()|[\]{}\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

function readLines(file, sshDir, depth = 0) {
  if (depth > 5 || !fs.existsSync(file) || !fs.statSync(file).isFile()) return [];
  const out = [];
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+?)(?:\s*=\s*|\s+)(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim().replace(/^"(.*)"$/, '$1');
    if (key !== 'include') {
      out.push([key, value]);
      continue;
    }
    for (const pat of value.split(/\s+/)) {
      const abs = path.isAbsolute(expand(pat)) ? expand(pat) : path.join(sshDir, pat);
      const dir = path.dirname(abs);
      if (!fs.existsSync(dir)) continue;
      const re = globRe(path.basename(abs));
      for (const f of fs.readdirSync(dir).sort()) {
        if (re.test(f)) out.push(...readLines(path.join(dir, f), sshDir, depth + 1));
      }
    }
  }
  return out;
}

// ~/.ssh/config 의 Host 를 세션 입력값 목록으로 바꾼다.
// ssh 와 같이 "먼저 나온 값이 우선"이며, Host * 같은 와일드카드 블록의 값은 기본값으로 적용한다.
function parse() {
  const sshDir = path.join(os.homedir(), '.ssh');
  const blocks = [{ patterns: ['*'], opts: {} }];
  let skip = false;
  for (const [key, value] of readLines(path.join(sshDir, 'config'), sshDir)) {
    if (key === 'host') {
      skip = false;
      blocks.push({ patterns: value.split(/\s+/), opts: {} });
    } else if (key === 'match') {
      skip = true;
    } else if (!skip) {
      const { opts } = blocks.at(-1);
      if (!(key in opts)) opts[key] = value;
    }
  }

  const names = [];
  for (const b of blocks.slice(1)) {
    for (const p of b.patterns) if (!/[*?!]/.test(p) && !names.includes(p)) names.push(p);
  }

  return names.map((name) => {
    const h = {};
    for (const b of blocks) {
      const negated = b.patterns.some((p) => p.startsWith('!') && globRe(p.slice(1)).test(name));
      if (negated || !b.patterns.some((p) => !p.startsWith('!') && globRe(p).test(name))) continue;
      for (const [k, v] of Object.entries(b.opts)) if (!(k in h)) h[k] = v;
    }
    const jump = h.proxyjump && h.proxyjump.toLowerCase() !== 'none' ? h.proxyjump.split(',')[0].trim() : '';
    return {
      name,
      host: h.hostname || name,
      port: Number(h.port) || 22,
      user: h.user || os.userInfo().username,
      auth: h.identityfile ? 'key' : 'agent',
      keyPath: h.identityfile || '',
      proxyJump: jump,
    };
  });
}

module.exports = { parse };

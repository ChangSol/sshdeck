'use strict';
// ~/.ssh/config 파서 검증. 가짜 HOME 을 만들어 실제 설정은 건드리지 않는다.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-cfg-'));
process.env.HOME = home;
fs.mkdirSync(path.join(home, '.ssh/config.d'), { recursive: true });
fs.writeFileSync(path.join(home, '.ssh/config'), `
# comment
Include config.d/*.conf
Include /nonexistent/file

Host bastion
  HostName 10.0.0.1
  User ops
  Port 2222
  IdentityFile ~/.ssh/bastion_key

Host web1 web2
  HostName=10.0.1.%h
  ProxyJump bastion

Host db-*
  User dbadmin

Host db-main
  HostName "10.0.2.5"
  ProxyJump ops@10.0.0.9:22

Host nojump
  ProxyJump none

Match host special
  User matched

Host *
  User fallback
  IdentityFile ~/.ssh/id_default
`);
fs.writeFileSync(path.join(home, '.ssh/config.d/extra.conf'), 'Host included\n  HostName inc.example.com\n  User inc\n');
fs.writeFileSync(path.join(home, '.ssh/config.d/skip.txt'), 'Host shouldnotappear\n');

const hosts = require('../src/sshconfig').parse();
const by = Object.fromEntries(hosts.map((h) => [h.name, h]));
try {
  assert.deepStrictEqual(hosts.map((h) => h.name), ['included', 'bastion', 'web1', 'web2', 'db-main', 'nojump']);
  assert.deepStrictEqual(by.bastion, { name: 'bastion', host: '10.0.0.1', port: 2222, user: 'ops', auth: 'key', keyPath: '~/.ssh/bastion_key', proxyJump: '' });
  assert.strictEqual(by.web1.proxyJump, 'bastion');
  assert.strictEqual(by.web1.user, 'fallback', 'Host * 의 User 가 기본값으로 적용');
  assert.strictEqual(by.web1.keyPath, '~/.ssh/id_default');
  assert.strictEqual(by['db-main'].user, 'dbadmin', '와일드카드 블록(db-*) 값이 Host * 보다 우선');
  assert.strictEqual(by['db-main'].host, '10.0.2.5');
  assert.strictEqual(by['db-main'].proxyJump, 'ops@10.0.0.9:22');
  assert.strictEqual(by.nojump.proxyJump, '');
  assert.strictEqual(by.included.host, 'inc.example.com');
  assert.strictEqual(by.included.user, 'inc');
  console.log('config-test ALL OK');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

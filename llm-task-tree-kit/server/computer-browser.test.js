import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,chmod,rm,writeFile,readFile,stat,mkdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createComputerBrowser,decryptCookieValue} from './computer-browser.js';

async function fakeChrome(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'computer-browser-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const binary = path.join(root, 'fake-chrome.sh');
  await writeFile(binary, `#!/bin/sh
out=""
for arg in "$@"; do
  case "$arg" in
    --screenshot=*) out="\${arg#--screenshot=}" ;;
  esac
done
printf '<html><head><title>测试页 &amp; more</title></head><body><p>hello</p><script>bad()</script></body></html>'
[ -n "$out" ] && printf 'PNG' > "$out"
`);
  await chmod(binary, 0o755);
  return {root, binary};
}

test('a page renders headlessly to screenshot, DOM, text and a local gallery', async t => {
  const {root, binary} = await fakeChrome(t);
  const browser = createComputerBrowser({projectRoot: root, chromePath: binary, chromeProfile: path.join(root, 'no-chrome')});
  const result = await browser.render({url: 'https://example.com', waitMs: 1000});
  assert.equal(result.ok, true);
  assert.equal(result.title, '测试页 & more');
  assert.equal(result.screenshotBytes, 3);
  assert.ok(result.screenshotPath.startsWith(path.join(root, '.task-tree-runs', 'screenshots')));
  const dom = await readFile(result.domPath, 'utf8');
  assert.match(dom, /<p>hello<\/p>/);
  const text = await readFile(result.textPath, 'utf8');
  assert.match(text, /hello/);
  assert.ok(!text.includes('bad()'), 'scripts are stripped from extracted text');
  const gallery = await readFile(result.gallery, 'utf8');
  assert.match(gallery, /web-\d+.*\.png/);
  assert.ok(existsSync(path.join(root, '.task-tree-runs', 'browser-profile')), 'the profile persists between renders');
});

function chromeCookieString(key, host, value) {
  const hash = crypto.createHash('sha256').update(host).digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), cipher.update(Buffer.concat([hash, Buffer.from(value)])), cipher.final()]);
}

test('v10 cookies decrypt with the Chrome key, newer app-bound cookies are refused', () => {
  const key = crypto.pbkdf2Sync('secret', 'saltysalt', 1003, 16, 'sha1');
  const encrypted = chromeCookieString(key, '.github.com', 'yes');
  assert.equal(decryptCookieValue(key, '.github.com', encrypted), 'yes');
  assert.notEqual(decryptCookieValue(key, '.other.com', encrypted), 'yes', 'a host hash mismatch does not yield the bare value');
  assert.equal(decryptCookieValue(key, '.github.com', Buffer.from('v20abcdef', 'latin1')), null);
});

test('a copied Chrome login is decrypted into plaintext so headless Chrome keeps it', async t => {
  const {root, binary} = await fakeChrome(t);
  const chromeRoot = await mkdtemp(path.join(os.tmpdir(), 'fake-chrome-profile-'));
  t.after(() => rm(chromeRoot, {recursive: true, force: true}));
  await mkdir(path.join(chromeRoot, 'Default', 'Network'), {recursive: true});
  await writeFile(path.join(chromeRoot, 'Local State'), JSON.stringify({os_crypt: {encrypted_key: 'fake'}}));
  const sourceDb = path.join(chromeRoot, 'Default', 'Network', 'Cookies');
  execFileSync('sqlite3', [sourceDb,
    "create table cookies(host_key text, name text, value text, encrypted_value blob);"]);
  const key = crypto.pbkdf2Sync('secret', 'saltysalt', 1003, 16, 'sha1');
  const enc = chromeCookieString(key, '.github.com', 'yes');
  execFileSync('sqlite3', [sourceDb], {
    input: `insert into cookies(host_key,name,value,encrypted_value) values('.github.com','logged_in','',x'${enc.toString('hex')}');\n`
  });
  const browser = createComputerBrowser({
    projectRoot: root, chromePath: binary, chromeProfile: chromeRoot,
    readSafeStorageKey: async () => key
  });
  const synced = await browser.syncLogin({});
  assert.equal(synced.ok, true);
  assert.equal(synced.decrypted, 2, 'both cookie db locations are decrypted');
  const copied = path.join(root, '.task-tree-runs', 'browser-profile', 'Default', 'Network', 'Cookies');
  assert.ok(existsSync(copied), 'cookies are copied into the automation profile');
  const plain = execFileSync('sqlite3', ['-json', copied,
    "select value, length(encrypted_value) as enc from cookies where name='logged_in';"]).toString();
  const row = JSON.parse(plain)[0];
  assert.equal(row.value, 'yes', 'the value is stored in the clear');
  assert.equal(row.enc, 0, 'the undecryptable blob is cleared');
  const history = await browser.history({limit: 5});
  assert.equal(Array.isArray(history.items), true);
});

test('non-web schemes are refused before launching anything', async t => {
  const {root, binary} = await fakeChrome(t);
  const browser = createComputerBrowser({projectRoot: root, chromePath: binary, chromeProfile: path.join(root, 'no-chrome')});
  await assert.rejects(browser.render({url: 'javascript:alert(1)'}),
    error => error.code === 'COMPUTER_BROWSER_INVALID_URL');
});

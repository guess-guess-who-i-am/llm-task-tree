import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,chmod,rm,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createComputerBrowser} from './computer-browser.js';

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

test('a page renders headlessly to screenshot, DOM and text without a window', async t => {
  const {root, binary} = await fakeChrome(t);
  const browser = createComputerBrowser({projectRoot: root, chromePath: binary});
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
});

test('non-web schemes are refused before launching anything', async t => {
  const {root, binary} = await fakeChrome(t);
  const browser = createComputerBrowser({projectRoot: root, chromePath: binary});
  await assert.rejects(browser.render({url: 'javascript:alert(1)'}),
    error => error.code === 'COMPUTER_BROWSER_INVALID_URL');
});

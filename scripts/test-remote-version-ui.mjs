import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { findChromium } from '../server/graph-render.js';

const { chromium } = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const browser = await chromium.launch({ headless: true, executablePath: findChromium() });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  const warning = '远程运行时待更新；已保留原服务和运行成果。';
  await page.route('http://ssh-version.test/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/remote-ssh') return route.fulfill({ json: { profiles: [], aliases: ['fixture'] } });
    if (url.pathname === '/api/remote-ssh/connect') return route.fulfill({ json: { job: {
      status: 'completed', profileId: 'fixture-profile', url: 'http://127.0.0.1:65432/',
      hostname: 'fixture-host', root: '/fixture-project', updatePending: true, warning } } });
    return route.fulfill({ contentType: 'text/html', body: '<button id="remoteSshBtn">SSH</button>' });
  });
  await page.goto('http://ssh-version.test/');
  await page.addScriptTag({ content: await readFile(new URL('../public/remote-ssh.js', import.meta.url), 'utf8') });
  await page.locator('#remoteSshBtn').click();
  await page.locator('input[name=host]').fill('fixture');
  await page.locator('input[name=projectRoot]').fill('/fixture-project');
  await page.getByRole('button', { name: '连接并打开' }).click();
  await page.getByText(warning, { exact: false }).waitFor();
  const link = page.getByRole('link', { name: '继续打开保留的远程服务' });
  await link.waitFor();
  assert.equal(page.url(), 'http://ssh-version.test/', 'must not navigate before the warning is visible');
  const target = new URL(await link.getAttribute('href'));
  assert.equal(target.origin, 'http://127.0.0.1:65432');
  assert.equal(target.searchParams.get('sshProfile'), 'fixture-profile');
  assert.equal(target.searchParams.get('sshLauncher'), 'http://ssh-version.test');
  console.log('PASS remote pending-version warning and explicit preserved-service navigation');
} finally { await browser.close(); }

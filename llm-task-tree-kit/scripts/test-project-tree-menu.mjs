import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, mkdir } from 'node:fs/promises';
const { chromium } = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const base = process.env.BASE_URL || 'http://127.0.0.1:5518';
const browser = await chromium.launch({ headless: true });
await mkdir('artifacts', { recursive: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  let saveFailure = false, savedMarkdown = '';
  if (process.env.LIVE_ASSETS !== '1') for (const file of ['index.html', 'app.js', 'styles.css']) {
    await page.route(base + (file === 'index.html' ? '/' : '/' + file), async route => route.fulfill({
      contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html',
      body: await readFile('public/' + file, 'utf8')
    }));
  }
  // A slow/unavailable project catalog must not delay the local tree choices.
  await page.route('**/api/projects', async route => {
    await new Promise(resolve => setTimeout(resolve, 400));
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"测试项目目录不可用"}' });
  });
  await page.route('**/api/tree**', async route => {
    if (route.request().method() === 'PUT') {
      savedMarkdown = route.request().postDataJSON().markdown;
      return route.fulfill({ status: saveFailure ? 503 : 200, contentType: 'application/json', body: saveFailure ? '{"error":"测试保存失败"}' : '{"ok":true}' });
    }
    return route.continue();
  });
  await page.goto(base);
  await page.waitForFunction(() => window.taskTreeBoot?.state === 'ready');
  if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  const registry = await (await fetch(base + '/api/trees')).json();
  const initial = await page.locator('#treeSelect').inputValue();
  const target = registry.trees.find(t => t.id !== initial);
  assert(target, 'fixture requires a second registered tree');
  await page.locator('#projectSwitchBtn').click();
  const choice = page.locator('#treeSelect');
  assert.equal(await page.locator('#projectMenu [data-tree-id]').count(), 0, 'project menu must not contain current-project trees');
  assert.equal(await page.locator('#projectMenu [data-project-root]').count(), 0, 'an unavailable project catalog must not invent a project entry');
  await page.getByText('读不到其它项目: 测试项目目录不可用', { exact: true }).waitFor();
  assert(await choice.isVisible(), 'project API failure must not hide current-project tree selector');
  // Exercise the real editor, but never write the user's tree to disk.
  await page.locator('#focusLensOpenBtn').click();
  saveFailure = true;
  await page.locator('.focusLensNextIdeaInput').fill('项目菜单保存保护测试');
  await page.locator('#focusLensClose').click();
  const saveFailureResponse = page.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/tree');
  await page.locator('#treeSelect').selectOption(target.id);
  assert.equal((await saveFailureResponse).status(), 503, 'switching a dirty tree must wait for the failed save');
  assert.equal(await page.locator('#treeSelect').inputValue(), initial);
  assert.notEqual(new URL(page.url()).searchParams.get('tree'), target.id);
  await page.waitForFunction(() => !document.querySelector('#projectSwitchBtn').disabled);
  saveFailure = false;
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/api/tree' && new URL(r.url()).searchParams.get('tree') === target.id && r.request().method() === 'GET');
  await page.locator('#treeSelect').selectOption(target.id); await loaded;
  assert(savedMarkdown.includes('项目菜单保存保护测试'), 'pending edit saved before switching');
  await page.waitForFunction(id => document.querySelector('#treeSelect').value === id, target.id);
  assert.equal(new URL(page.url()).searchParams.get('tree'), target.id);
  assert(await page.locator('#projectMenu').evaluate(el => el.classList.contains('hidden')));
  await page.locator('#projectSwitchBtn').click();
  assert.equal(await page.locator('#projectMenu [data-project-root]').count(), 0);
  await page.keyboard.press('ArrowDown');
  assert(await page.evaluate(() => document.activeElement.id === 'projectSwitchBtn' || !!document.activeElement.dataset.projectRoot));
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'projectSwitchBtn');
  await page.reload(); await page.waitForFunction(() => window.taskTreeBoot?.state === 'ready');
  assert.equal(await page.locator('#treeSelect').inputValue(), target.id);
  if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  await page.setViewportSize({ width: 320, height: 700 });
  await page.locator('#projectSwitchBtn').click();
  const box = await page.locator('#projectMenu').boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 320 && box.y + box.height <= 700, JSON.stringify(box));
  await page.keyboard.press('Escape');
  await page.route('**/api/projects', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ projects: [{ name: '另一个工作目录', root: '/test/project', port: 5505 }, { name: '当前项目', root: '/test/current', port: 5506, current: true }] }) }));
  await page.locator('#projectSwitchBtn').click();
  await page.getByRole('menuitem', { name: /另一个工作目录/ }).waitFor();
  assert.equal(await page.locator('#projectMenu [data-tree-id]').count(), 0);
  await page.screenshot({ path: 'artifacts/project-tree-menu-320.png' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: 'artifacts/project-tree-menu-1440.png' });
  assert.deepEqual(errors, []);
  console.log('项目菜单：树列表、项目目录失败降级、保存失败保护/恢复、切换/刷新恢复、跨项目入口、键盘及320px布局通过');
} finally { await browser.close(); }

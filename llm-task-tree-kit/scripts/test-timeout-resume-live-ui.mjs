import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const browser = await chromium.launch({ headless: true });
try {
  for (const port of [5518, 5505]) {
    const base = `http://127.0.0.1:${port}`;
    const original = await (await fetch(base + '/api/codex/runs')).json();
    const actual = original.runs.find(r => r.status === 'failed');
    const fixture = actual || { id: 'timeout-ui-fixture', treeId: 'method', nodeId: 'N2', status: 'failed',
      messages: [{ role: 'user', content: '测试原节点上下文' }], output: '已收到的部分结果',
      error: 'DeepSeek 请求超时', createdAt: new Date(Date.now() - 600000).toISOString(), updatedAt: new Date().toISOString() };
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = []; let sent; page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (!actual && pathname === '/api/codex/runs') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ runs: [fixture] }) });
      if (route.request().method() !== 'GET') {
        if (pathname === '/api/codex/run') {
          sent = route.request().postDataJSON();
          return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"验收拦截：未向模型发送"}' });
        }
        return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
      }
      return route.continue();
    });
    await page.goto(base); await page.waitForFunction(() => window.taskTreeBoot?.state === 'ready');
    if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
    await page.locator('#directRunReopenBtn').click();
    await page.locator('#directRunConversationSelect').selectOption(fixture.id);
    assert.equal(await page.locator('#directRunSendBtn').isDisabled(), false);
    assert.match(await page.locator('#directRunMessageInput').getAttribute('placeholder'), /留空.*发送/);
    await page.locator('#directRunMessageInput').fill('');
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/codex/run' && r.request().method() === 'POST');
    await page.locator('#directRunSendBtn').click(); await response;
    assert.equal(sent.nodeId, fixture.nodeId); assert.equal(sent.treeId, fixture.treeId); assert.equal(sent.fresh, false);
    assert.match(sent.prompt, /继续.*未完成/);
    if (fixture.workspacePath) assert(sent.prompt.includes(fixture.workspacePath));
    assert.deepEqual(errors, []);
    const after = await (await fetch(base + '/api/codex/runs')).json();
    assert.deepEqual(after.runs.map(r => [r.id, r.status, r.messages, r.output]), original.runs.map(r => [r.id, r.status, r.messages, r.output]));
    console.log(`${port}: 实际前端空发送续接同节点，原记录不变；未调用模型`);
    await page.close();
  }
} finally { await browser.close(); }

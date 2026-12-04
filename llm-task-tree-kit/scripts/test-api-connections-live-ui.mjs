import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('../prototype/swimlane-view/node_modules/playwright');
const browser = await chromium.launch({ headless: true });
try {
  for (const port of [5518, 5505]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const publicConfig = await (await fetch(`http://127.0.0.1:${port}/api/api-connections`)).json();
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => window.taskTreeBoot?.state === 'ready');
    if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
    await page.locator('#topbarMoreBtn').click();
    await page.locator('#apiConnectionsBtn').click();
    await page.locator('.apiConnectionsDialog fieldset').first().waitFor();
    assert.equal(await page.locator('.apiConnectionsDialog fieldset').count(), 3);
    for (const kind of ['execution', 'collaboration', 'knowledge']) {
      const section = page.locator(`[data-api-kind="${kind}"]`);
      assert.equal(await section.locator('[data-field="apiKey"]').inputValue(), '');
      const field = kind === 'collaboration' ? 'selectedModels' : 'model';
      for (const model of publicConfig.connections[kind].effective.models) {
        assert((await section.locator(`[data-field="${field}"] option`).allTextContents()).includes(model));
      }
    }
    await page.screenshot({ path: `artifacts/api-connections-live-${port}.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.locator('.apiConnectionsDialog').evaluate(el => el.getBoundingClientRect().width <= window.innerWidth));
    assert.deepEqual(errors, []);
    console.log(`${port}: 三套配置可打开，模型选项一致，密钥不回显，桌面/手机布局通过`);
    await page.close();
  }
} finally { await browser.close(); }

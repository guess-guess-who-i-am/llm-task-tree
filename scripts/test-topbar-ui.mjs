import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, mkdir } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { chromium } = require('../prototype/swimlane-view/node_modules/playwright');
const url = process.env.BASE_URL || 'http://127.0.0.1:5518';
const browser = await chromium.launch({ headless: true });
await mkdir('artifacts', { recursive: true });
try {
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  // Test the real frontend against the existing service without changing the user's tree.
  for (const file of process.env.LIVE_ASSETS === '1' ? [] : ['index.html','app.js','styles.css']) {
    await page.route(url + (file === 'index.html' ? '/' : '/' + file), async route => {
      await route.fulfill({ contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html', body: await readFile('public/' + file, 'utf8') });
    });
  }
  await page.route('**/api/tree**', async route => {
    if (route.request().method() === 'PUT') return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
    await route.continue();
  });
  await page.goto(url);
  await page.waitForFunction(() => window.taskTreeBoot?.state === 'ready');
  if (await page.locator('#projectOverviewDialog').evaluate(el => el.open)) await page.locator('#projectOverviewClose').click();
  const dimensions = [];
  for (const width of [1920,1440,1024,768,700,640,390,320]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = await page.locator('.topbar').evaluate(el => {
      const controls = [...el.querySelectorAll('button,select,summary')].filter(e => e.getClientRects().length && !e.closest('.topbarMorePanel,.projectMenu,.codexThreadMenu'));
      const boxes = controls.map(e => ({ id: e.id, ...Object.fromEntries(['left','right','top','bottom','height','width'].map(k => [k,e.getBoundingClientRect()[k]])) }));
      return { height: el.getBoundingClientRect().height, width: innerWidth, boxes };
    });
    assert(geometry.height <= (width <= 700 ? 94 : 60), JSON.stringify(geometry));
    assert(geometry.boxes.every(b => b.left >= 0 && b.right <= width && b.height === 34), JSON.stringify(geometry));
    for (let a = 0; a < geometry.boxes.length; a++) for (let b = a+1; b < geometry.boxes.length; b++) {
      const x = geometry.boxes[a], y = geometry.boxes[b];
      assert(!(Math.min(x.right,y.right)-Math.max(x.left,y.left)>1 && Math.min(x.bottom,y.bottom)-Math.max(x.top,y.top)>1), `overlap at ${width}: ${x.id}, ${y.id}`);
    }
    await page.locator('#topbarMoreBtn').click();
    await page.locator('#topbarMore').evaluate(el => { if (!el.open) throw new Error('menu not opened'); });
    const rect = await page.locator('#topbarMorePanel').boundingBox();
    assert(rect.x >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= 900, JSON.stringify(rect));
    for (const id of ['apiConnectionsBtn','layoutTreeBtn','nodeCardCompactBtn','createTreeBtn','addChildBtn','shutdownBtn']) assert(await page.locator('#'+id).isVisible(), id);
    if ([1440,390].includes(width)) await page.screenshot({ path: `artifacts/topbar-menu-${width}.png` });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#topbarMoreBtn').getAttribute('aria-expanded'), 'false');
    await page.locator('#topbarMoreBtn').evaluate(el => el.blur());
    if ([1440,390].includes(width)) await page.screenshot({ path: `artifacts/topbar-${width}.png` });
    dimensions.push({ width, topbarHeight: geometry.height, visibleControls: geometry.boxes.length });
  }
  await page.setViewportSize({ width:1440, height:900 });
  await page.locator('#topbarMoreBtn').focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'addChildBtn');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'createTreeBtn');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'topbarMoreBtn');
  await page.locator('#topbarMoreBtn').click();
  await page.locator('#apiConnectionsBtn').click();
  await page.locator('.apiConnectionsDialog [data-api-close]').waitFor();
  assert.equal(await page.locator('#topbarMore').evaluate(el => el.open), false);
  await page.locator('.apiConnectionsDialog [data-api-close]').click();
  await page.locator('#topbarMoreBtn').click();
  await page.locator('#edgeDimOpacity').fill('65');
  assert.equal(await page.evaluate(() => localStorage.getItem('taskTree.edgeDimOpacity')), '0.65');
  assert.equal(await page.locator('#topbarMore').evaluate(el => el.open), true);
  await page.locator('#fitViewBtn').click();
  assert.equal(await page.locator('#topbarMore').evaluate(el => el.open), false);
  await page.locator('#topbarMoreBtn').click();
  const compact = await page.locator('#nodeCardCompactBtn').getAttribute('aria-pressed');
  await page.locator('#nodeCardCompactBtn').click();
  assert.notEqual(await page.locator('#nodeCardCompactBtn').getAttribute('aria-pressed'), compact);
  await page.locator('#projectOverviewBtn').click();
  assert(await page.locator('#projectOverviewDialog').evaluate(el => el.open));
  await page.locator('#projectOverviewClose').click();
  const ids = await page.locator('.topbar [id]').evaluateAll(els => els.map(e => e.id));
  assert.equal(ids.length, new Set(ids).size);
  const names = await page.locator('.topbar button,.topbar summary,.topbar select').evaluateAll(els => els.filter(e=>!e.hidden).map(e=>({id:e.id,name:e.getAttribute('aria-label')||e.textContent.trim()||e.title})));
  assert(names.every(e=>e.name), JSON.stringify(names));
  // Contrast ratio for the primary action (WCAG AA requires 4.5:1).
  const contrast = await page.locator('#openInCodexBtn').evaluate(el => {
    const luminance = color => { const v=color.match(/\d+/g).slice(0,3).map(Number).map(x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4});return .2126*v[0]+.7152*v[1]+.0722*v[2]; };
    const s=getComputedStyle(el),a=luminance(s.color),b=luminance(s.backgroundColor);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  });
  assert(contrast >= 4.5, String(contrast));
  await page.goto(url+'/?embed=1');
  await page.waitForFunction(() => window.taskTreeBoot?.state === 'ready');
  await page.setViewportSize({ width:390, height:700 });
  await page.locator('#topbarMoreBtn').click();
  assert(await page.locator('#edgeDimOpacity').isVisible(), 'embedded menu must retain its controls');
  const embeddedRect = await page.locator('#topbarMorePanel').boundingBox();
  assert(embeddedRect.x >= 0 && embeddedRect.x+embeddedRect.width<=390 && embeddedRect.y+embeddedRect.height<=700, JSON.stringify(embeddedRect));
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok:true, dimensions, primaryContrast:contrast, keyboard:true, apiEntry:true, existingControls:true },null,2));
} finally { await browser.close(); }

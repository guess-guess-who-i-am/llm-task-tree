import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {findChromium} from '../server/graph-render.js';
import {embedApiShim} from '../server/widget-bundle.js';

const {chromium} = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const consumer = source.slice(source.indexOf('function projectRuntimeUrl('), source.indexOf('async function probeBackendConnection('));
const styles = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
const browser = await chromium.launch({headless:true, executablePath:findChromium()});
try {
  const page = await browser.newPage();
  await page.route('http://runtime-version.test/**', route => route.fulfill({contentType:'text/html', body:'<!doctype html><body><main>任务图</main></body>'}));
  await page.goto('http://runtime-version.test/?expectedRuntimeRevision=expected');
  await page.addStyleTag({content:styles});
  await page.addScriptTag({content:consumer});
  await page.evaluate(() => renderRuntimeUpdateStatus({runtimeRevision:'old-stamped-build'}));
  await page.locator('#runtimeUpdateWarning').waitFor({state:'visible'});
  assert.match(await page.locator('#runtimeUpdateWarning').textContent(), /未生效/);
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:850});
    const box = await page.locator('#runtimeUpdateWarning').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, `warning fits ${width}px viewport`);
  }
  await page.evaluate(() => renderRuntimeUpdateStatus({runtimeRevision:'expected'}));
  assert.equal(await page.locator('#runtimeUpdateWarning').count(), 0);
  assert.equal(new URL(page.url()).searchParams.has('expectedRuntimeRevision'), false);
  await page.evaluate(() => {
    history.replaceState(null, '', projectRuntimeUrl({url:location.href,updatePending:true,desiredRevision:null}));
    renderRuntimeUpdateStatus({runtimeRevision:'old-stamped-build'});
  });
  assert.match(await page.locator('#runtimeUpdateWarning').textContent(), /无法核对/);
  await page.evaluate(() => {
    renderRuntimeUpdateStatus({runtimeRevision:'verified',desiredRevision:'verified',updatePending:false});
  });
  assert.equal(await page.locator('#runtimeUpdateWarning').count(), 0);
  assert.equal(new URL(page.url()).searchParams.has('runtimeUpdatePending'), false);
  // Exercise the real embedded fetch shim: only the tool's body reaches app.js.
  await page.evaluate(() => {window.openai = {callTool:async () => ({content:[{type:'text',text:JSON.stringify({status:200,body:JSON.stringify({runtimeRevision:'old-stamped-build',updatePending:true,desiredRevision:'expected'})})}]})};});
  await page.addScriptTag({content:embedApiShim()});
  await page.evaluate(async () => renderRuntimeUpdateStatus(await (await fetch('/api/project')).json()));
  await page.locator('#runtimeUpdateWarning').waitFor({state:'visible'});
  assert.match(await page.locator('#runtimeUpdateWarning').textContent(), /未生效/);
  console.log('PASS desktop revision query, narrow-screen warning, verified-current cleanup, real embedded fetch consumer');
} finally {await browser.close();}

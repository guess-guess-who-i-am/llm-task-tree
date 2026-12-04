// Opt-in: exercises the actual saved hyf connection through the local IDE.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
import {findChromium} from '../server/graph-render.js';
const {chromium}=createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const browser=await chromium.launch({headless:true,executablePath:findChromium()});
try {
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:5518/');
  await page.locator('#pageBootStatus').waitFor({state:'hidden'});
  if(await page.locator('#projectOverviewDialog').isVisible())await page.locator('#projectOverviewClose').click();
  await page.locator('#projectSwitchBtn').click();
  await page.getByRole('menuitem',{name:'SSH 远程工作区…'}).click();
  await page.locator('.remoteSshDialog select[data-profiles]').selectOption('c21161c47e091994421c');
  assert.equal(await page.locator('input[name=host]').inputValue(),'hyf');
  assert.equal(await page.locator('input[name=projectRoot]').inputValue(),'/home/hyf/memes');
  await page.getByRole('button',{name:'连接并打开'}).click();
  await page.waitForURL('**/*sshProfile=c21161c47e091994421c*',{timeout:120000});
  await page.locator('#pageBootStatus').waitFor({state:'hidden'});
  if(await page.locator('#projectOverviewDialog').isVisible())await page.locator('#projectOverviewClose').click();
  await page.waitForFunction(()=>document.querySelector('#projectSwitchName')?.textContent.includes('远程'));
  const info=await page.evaluate(()=>fetch('/api/project').then(r=>r.json()));
  assert.equal(info.root,'/home/hyf/memes');assert.equal(info.executionHost.mode,'ssh');
  assert.ok(await page.locator('#treeSelect option').count()>0);
  const url=page.url();
  await page.screenshot({path:path.resolve('artifacts/remote-ssh-live.png'),fullPage:true});
  await page.locator('#projectSwitchBtn').click();
  await page.getByRole('menuitem',{name:'SSH 远程工作区…'}).click();
  await page.waitForURL('http://127.0.0.1:5518/?sshManage=1');
  await page.locator('.remoteSshDialog').waitFor({state:'visible'});
  assert.deepEqual(errors,[]);
  console.log('PASS actual local connect → remote tree → local manager',JSON.stringify({url,root:info.root,hostname:info.executionHost.hostname,pageErrors:errors}));
} finally {await browser.close();}

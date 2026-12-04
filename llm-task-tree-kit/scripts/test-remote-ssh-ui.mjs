import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findChromium } from '../server/graph-render.js';

const root = path.resolve(import.meta.dirname, '..');
const fixture = await mkdtemp(path.join(os.tmpdir(), 'remote-ssh-ui-'));
await writeFile(path.join(fixture, 'task-tree.md'), '# LLM Task Graph\n\n## ROOT - 远程界面测试\n- Problem: 测试连接与切换。\n- NextIdea: 查看树。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
const child = spawn(process.execPath, [path.join(root,'server.js')], { cwd: root,
  env: {...process.env,PORT:'0',HOST:'127.0.0.1',TASK_TREE_PROJECT_ROOT:fixture},stdio:['ignore','pipe','pipe'] });
let browser;
try {
  const url = await new Promise((resolve,reject)=>{
    let stdout='',stderr='';
    const timer=setTimeout(()=>reject(new Error(stderr)),15000);
    child.stdout.on('data',data=>{stdout+=data;const match=stdout.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
    child.stderr.on('data',data=>{stderr+=data;});child.once('error',reject);
  });
  const response=await fetch(url+'/api/remote-ssh');
  assert.equal(response.status,200); assert.ok(Array.isArray((await response.json()).aliases));
  const denied=await fetch(url+'/api/remote-ssh/save',{method:'POST',headers:{origin:'https://example.com','content-type':'application/json'},body:'{}'});
  assert.equal(denied.status,403);
  const {chromium}=createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
  browser=await chromium.launch({headless:true,executablePath:findChromium()});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  let connectRequests=[], fail=true;
  await page.route('**/api/remote-ssh',route=>route.fulfill({json:{profiles:[],aliases:['hyf']}}));
  await page.route('**/api/remote-ssh/connect',async route=>{
    connectRequests.push(route.request().postDataJSON());
    await route.fulfill({status:202,json:{job:{id:'test',profileId:'test-profile',status:'running',message:'正在连接 SSH…'}}});
  });
  await page.route('**/api/remote-ssh/jobs/*',route=>route.fulfill({json:{job:fail?
    {status:'failed',error:'模拟 SSH 认证失败'}:
    {status:'completed',profileId:'test-profile',url,root:'/home/hyf/memes',hostname:'server194'}}}));
  await page.goto(url);
  await page.locator('#pageBootStatus').waitFor({state:'hidden'});
  await page.locator('#projectSwitchBtn').click();
  await page.getByRole('menuitem',{name:'SSH 远程工作区…'}).click();
  const dialog=page.locator('.remoteSshDialog');await dialog.waitFor({state:'visible'});
  await page.locator('input[name=projectRoot]').fill('/home/hyf/memes');
  await page.getByRole('button',{name:'连接并打开'}).click();
  await page.getByText('模拟 SSH 认证失败',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'连接并打开'}).isEnabled(),true);
  assert.equal(connectRequests[0].host,'hyf');assert.equal(connectRequests[0].projectRoot,'/home/hyf/memes');
  await page.screenshot({path:path.join(root,'artifacts/remote-ssh-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await dialog.evaluate(element=>element.getBoundingClientRect().right<=innerWidth));
  await page.screenshot({path:path.join(root,'artifacts/remote-ssh-mobile.png')});
  fail=false;
  await page.getByRole('button',{name:'连接并打开'}).click();
  await page.waitForURL('**/*sshProfile=test-profile*');
  assert.equal(new URL(page.url()).searchParams.get('sshLauncher'),url);
  await page.locator('#pageBootStatus').waitFor({state:'hidden'});
  await page.evaluate(()=>window.taskTreeRemote.switchProject('/home/hyf/other'));
  await page.waitForURL('**/*sshConnect=test-profile*');
  assert.equal(new URL(page.url()).searchParams.get('sshRoot'),'/home/hyf/other');
  assert.deepEqual(errors,[]);
  console.log('PASS SSH HTTP contract/origin, desktop/mobile, failure recovery, connect navigation, remote project reconnect');
} finally {
  await browser?.close();child.kill('SIGTERM');await new Promise(resolve=>child.once('close',resolve));
  await rm(fixture,{recursive:true,force:true});
}

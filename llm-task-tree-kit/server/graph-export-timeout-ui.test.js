import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {findChromium} from './graph-render.js';
const {chromium}=createRequire(import.meta.url)(path.resolve(import.meta.dirname,'../../prototype/swimlane-view/node_modules/playwright'));

test('HTML export survives a response taking longer than fifteen seconds and opens offline',{timeout:50000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'export-timeout-'));
  await mkdir(path.join(root,'codex'));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 慢链路也能完整导出\n- Problem: 下载有进展就应该继续\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const source=path.resolve(import.meta.dirname,'..');
  const child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'absent-api.json')},stdio:['ignore','pipe','pipe']});
  const browser=await chromium.launch({headless:true,executablePath:findChromium()});
  t.after(async()=>{
    await browser.close();
    if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});}
    await rm(root,{recursive:true,force:true});
  });
  let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
  let base;
  for(let i=0;i<300;i++){
    base=stdout.match(/running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if(base)break;if(child.exitCode!==null)throw Error(stderr);
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.ok(base,stderr);
  const page=await browser.newPage({acceptDownloads:true}),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await page.locator('#projectOverviewDialog').evaluate(el=>el.open))await page.locator('#projectOverviewClose').click();
  // The original read applies a 15s deadline to this entire download.
  await page.route('**/api/graph-export-assets',async route=>{
    const response=await route.fetch();
    await new Promise(resolve=>setTimeout(resolve,16000));
    await route.fulfill({response});
  });
  const download=page.waitForEvent('download',{timeout:20000}).catch(async error=>{
    throw Error(error.message+'; '+await page.locator('#saveState').textContent());
  });
  await page.locator('#exportTreeHtmlBtn').click();
  const file=path.join(root,'export.html');await(await download).saveAs(file);
  assert.match(await readFile(file,'utf8'),/慢链路也能完整导出/);
  const offline=await browser.newContext({offline:true}),view=await offline.newPage();
  await view.goto(pathToFileURL(file).href);await view.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  assert.equal(await view.locator('.graphNode').count(),1);
  assert.match(await view.locator('.graphNode').innerText(),/慢链路也能完整导出/);
  assert.deepEqual(errors,[]);await offline.close();
});

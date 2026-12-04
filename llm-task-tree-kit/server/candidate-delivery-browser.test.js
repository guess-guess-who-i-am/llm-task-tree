import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {findChromium} from './graph-render.js';

test('production IDE HTTP and browser: preview actual tree, choose delivery, preserve failed verdict and other files, recover on reload',{timeout:60000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'delivery-browser-'));
  const tree=value=>`# LLM Task Graph\n## ROOT - 用户选择合入\n- Position: 80,80\n- Problem: 保留可以使用的成果\n- CurrentResult: ${value}\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
  await writeFile(path.join(root,'task-tree.md'),tree('主树旧内容'));
  await writeFile(path.join(root,'conflict.txt'),'base\n');
  await writeFile(path.join(root,'coincident.txt'),'before\n');
  const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('browser-fixture');
  const workerPath=await workspace.createWorker('browser-fixture','node',state.snapshotCommit);
  await writeFile(path.join(workerPath,'task-tree.md'),tree('候选内容已经实际写入'));
  await writeFile(path.join(workerPath,'useful.txt'),'useful\n');
  await writeFile(path.join(workerPath,'conflict.txt'),'candidate\n');
  await writeFile(path.join(workerPath,'coincident.txt'),'same without receipt\n');
  await writeFile(path.join(root,'coincident.txt'),'same without receipt\n');
  await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({schema:'task-tree-direct-state/v2',runs:[{
    id:'preview-run',treeId:'method',nodeId:'ROOT',conversationId:'preview-conversation',status:'failed',prompt:'完成节点',
    messages:[{role:'user',content:'完成节点'},{role:'assistant',content:'完成了一部分成果'}],output:'完成了一部分成果',
    error:'账户额度不足，验收中断',review:{verdict:'failed',failureCategory:'model-quota',reason:'账户额度不足，验收中断'},workerCompleted:true,
    checkpoint:{runId:'browser-fixture',workerPath,snapshotCommit:state.snapshotCommit,integrationPath:state.integrationPath},
    createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()
  }],conversations:[]}));
  const codexHome=path.join(root,'codex');await mkdir(codexHome);
  const child=spawn(process.execPath,[path.resolve(import.meta.dirname,'../server.js')],{env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,CODEX_HOME:codexHome,TASK_TREE_NO_OPEN:'1',TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'missing.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json')},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>{child.once('exit',resolve);setTimeout(()=>{child.kill('SIGKILL');resolve();},3000).unref();});}await rm(root,{recursive:true,force:true});});
  const base=await new Promise((resolve,reject)=>{let log='',errors='';const timer=setTimeout(()=>reject(Error('startup timeout '+errors)),15000);child.stderr.on('data',c=>errors+=c);child.stdout.on('data',c=>{log+=c;const match=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.once('error',reject);child.once('exit',code=>{clearTimeout(timer);reject(Error('server exited '+code+' '+errors));});});
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const executablePath=findChromium(),browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);await page.locator('#directRunReopenBtn').click();
  // A busy old process may still serve its old API while shared UI assets update.
  // Reject that contract explicitly; never invent integration history from it.
  const deliveryUrl=base+'/api/codex/run/preview-run/deliveries';
  await page.route(deliveryUrl,async route=>{
    const response=await route.fetch(),body=await response.json();
    for(const candidate of body.candidates)delete candidate.summary;
    await route.fulfill({response,json:body});
  });
  await page.getByRole('button',{name:'预览差异 / 选择合入',exact:true}).click();
  await page.locator('[data-delivery-status]').filter({hasText:'当前后台尚未载入新版成果状态'}).waitFor();
  assert.equal(await page.locator('[data-delivery-apply]').isDisabled(),true);
  await page.unroute(deliveryUrl);
  await page.getByRole('button',{name:'重新核对候选',exact:true}).click();
  await page.locator('[data-delivery-status]').filter({hasText:'预览不会改动'}).waitFor();
  assert.ok((await page.getByRole('checkbox',{name:'选择 task-tree.md',exact:true}).boundingBox()).width<=24,'checkbox must not consume the file name column');
  assert.match(await page.locator('[data-delivery-project]').textContent(),new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  assert.match(await page.locator('[data-delivery-review]').textContent(),/验收中断，尚未得出最终结论.*账户额度不足/);
  assert.match(await page.locator('[data-delivery-summary]').textContent(),/相对原始基线修改 4 个文件；当前与主项目一致 1 个，仍有差异 3 个/);
  assert.match(await page.locator('[data-delivery-files] label').filter({hasText:'coincident.txt'}).textContent(),/没有此候选的合入回执/);
  assert.equal(await page.getByRole('checkbox',{name:'选择 coincident.txt',exact:true}).isDisabled(),true);
  await page.getByRole('button',{name:'task-tree.md',exact:true}).click();
  await page.locator('[data-delivery-preview]').getByText('候选内容已经实际写入',{exact:true}).waitFor();
  assert.match(await readFile(path.join(root,'task-tree.md'),'utf8'),/主树旧内容/);
  await page.getByRole('checkbox',{name:'选择 task-tree.md',exact:true}).check();
  await page.getByRole('button',{name:'合入所选 1 个文件',exact:true}).click();
  await page.locator('[data-delivery-status]').filter({hasText:'本次新增合入 1 个文件'}).waitFor();
  assert.match(await readFile(path.join(root,'task-tree.md'),'utf8'),/候选内容已经实际写入/);
  await assert.rejects(readFile(path.join(root,'useful.txt')),e=>e.code==='ENOENT');
  assert.equal((await (await fetch(base+'/api/codex/run/preview-run')).json()).run.status,'failed');
  assert.equal((await (await fetch(base+'/api/codex/run/preview-run')).json()).run.manualDeliveries.length,1);
  assert.equal(await page.getByRole('checkbox',{name:'选择 task-tree.md',exact:true}).isDisabled(),true);
  assert.match(await page.locator('[data-delivery-files] label').filter({hasText:'task-tree.md'}).textContent(),/已有合入回执，当前与主项目一致/);
  await writeFile(path.join(root,'conflict.txt'),'user changed\n');
  await page.getByRole('checkbox',{name:'选择 conflict.txt',exact:true}).check();
  await page.getByRole('checkbox',{name:'选择 useful.txt',exact:true}).check();
  await page.getByRole('button',{name:'合入所选 2 个文件',exact:true}).click();
  await page.locator('[data-delivery-status]').filter({hasText:'未覆盖任何当前修改'}).waitFor();
  await assert.rejects(readFile(path.join(root,'useful.txt')),e=>e.code==='ENOENT');
  await page.getByRole('checkbox',{name:'选择 conflict.txt',exact:true}).uncheck();
  await page.getByRole('button',{name:'合入所选 1 个文件',exact:true}).click();
  await page.locator('[data-delivery-status]').filter({hasText:'本次新增合入 1 个文件'}).waitFor();
  assert.equal(await readFile(path.join(root,'useful.txt'),'utf8'),'useful\n');
  assert.equal(await readFile(path.join(root,'conflict.txt'),'utf8'),'user changed\n');
  await page.reload();await page.locator('#directRunReopenBtn').click();
  await page.getByRole('button',{name:'预览差异 / 选择合入',exact:true}).click();
  await page.locator('[data-delivery-receipts]').filter({hasText:'用户选择合入记录：2 次'}).waitFor();
  assert.equal((await (await fetch(base+'/api/codex/run/preview-run')).json()).run.review.verdict,'failed');
  assert.equal((await (await fetch(base+'/api/codex/run/preview-run')).json()).run.manualDeliveries.length,2);
  assert.deepEqual(errors,[]);
  const artifactDir=path.resolve(import.meta.dirname,'../artifacts');await mkdir(artifactDir,{recursive:true});
  await page.screenshot({path:path.join(artifactDir,'candidate-delivery-status-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  const box=await page.locator('.candidateDeliveryDialog').boundingBox();assert.ok(box.width<=390);
  assert.ok((await page.getByRole('checkbox',{name:'选择 task-tree.md',exact:true}).boundingBox()).width<=24);
  await page.screenshot({path:path.join(artifactDir,'candidate-delivery-status-mobile.png')});
  const invalid=await fetch(base+'/api/codex/run/preview-run/deliveries',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({previewToken:'forged',files:['useful.txt']})});assert.equal(invalid.status,409);
});

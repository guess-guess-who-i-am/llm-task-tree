import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {findChromium} from './graph-render.js';
import {materializeParallelBranches,recordParallelBranchResults} from './parallel-branch-tree.js';
import {patchNodeFields} from './tree-node-patch.js';

const main='# LLM Task Graph\n## ROOT - 来源根节点\n- Position: 80,80\n- Problem: 返回正确树与节点\n## N1 - 第一层\n- Position: 80,1000\n- Folded: true\n- SubtreeFile: subtrees/N1.md\n## N2 - 目标节点\n- Position: 700,1000\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n## E1\n- Endpoints: ROOT, N1\n## E2\n- Endpoints: ROOT, N2\n';
const sub='# LLM Task Graph Subtree\n> Fold root: N1\n## N1 - 第一层\n- Position: 80,80\n## N1_A - 第二层\n- Position: 80,1000\n- Folded: true\n- SubtreeFile: subtrees/deep.md\n# GraphState\n- Current: N1\n- Next: N1_A\n# Edges\n## EA\n- Endpoints: N1, N1_A\n';
const deep='# LLM Task Graph Subtree\n> Fold root: N1_A\n## N1_A - 第二层\n- Position: 80,80\n## N1_B - 深层目标\n- Position: 80,1000\n# GraphState\n- Current: N1_A\n- Next: N1_B\n# Edges\n## EB\n- Endpoints: N1_A, N1_B\n';

test('source links open the real tree and node, restore nested parents and keep delivery controls usable',{timeout:60000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'source-tree-nav-'));
  await mkdir(path.join(root,'subtrees'));await mkdir(path.join(root,'trees'));
  await writeFile(path.join(root,'task-tree.md'),main);
  await writeFile(path.join(root,'trees/reference.md'),main);
  await writeFile(path.join(root,'subtrees/N1.md'),sub);
  await writeFile(path.join(root,'subtrees/deep.md'),deep);
  await writeFile(path.join(root,'task-trees.json'),JSON.stringify({schema:'task-tree-registry/v1',activeMethod:'method',trees:[{id:'method',role:'method',title:'主树',path:'task-tree.md'},{id:'reference',role:'reference',title:'独立树',path:'trees/reference.md'}]}));
  const child=spawn(process.execPath,[path.resolve(import.meta.dirname,'../server.js')],{env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,CODEX_HOME:path.join(root,'codex'),TASK_TREE_NO_OPEN:'1',TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'missing.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json')},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){const done=new Promise(resolve=>child.once('exit',resolve));child.kill();await done;}await rm(root,{recursive:true,force:true});});
  const base=await new Promise((resolve,reject)=>{let log='',errors='';const timer=setTimeout(()=>reject(Error('startup timeout '+errors)),15000);child.stderr.on('data',c=>errors+=c);child.stdout.on('data',c=>{log+=c;const match=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.once('error',reject);child.once('exit',code=>{clearTimeout(timer);reject(Error('server exited '+code+' '+errors));});});
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const executablePath=findChromium(),browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(8000);
  const errors=[],badSubtreeRequests=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.url().includes('/api/subtree-file')&&!r.ok())badSubtreeRequests.push(r.url());});
  await page.goto(base+'/?tree=method&node=N2');
  await page.waitForFunction(()=>typeof nodes!=='undefined'&&selectedId==='N2');
  assert.equal(await page.evaluate(()=>selectedId),'N2','URL must select the requested node');
  const cases=[['method','task-tree.md','ROOT',null],['reference','trees/reference.md','N2',null],['method','subtrees/N1.md','N1_A','subtrees/N1.md'],['method','subtrees/deep.md','N1_B','subtrees/deep.md']];
  for(const [treeId,treePath,nodeId,subtree] of cases){
    await page.goto(base+'/?tree=reference&subtree=subtrees/N1.md');
    await page.waitForFunction(()=>typeof workspaceMode!=='undefined'&&workspaceMode==='subtree');
    await page.evaluate(run=>{const host=document.createElement('div');host.id='navigation-fixture';host.innerHTML=directRunParallelHtml(run);document.body.append(host);},{id:'fixture',status:'completed',treeId,treePath,nodeId});
    const link=page.locator('#navigation-fixture a').filter({hasText:'查看来源树'});
    const popupPromise=page.waitForEvent('popup');await link.click();const target=await popupPromise;
    target.on('pageerror',e=>errors.push(e.message));
    await target.bringToFront();
    try {await target.waitForFunction(id=>typeof nodes!=='undefined'&&selectedId===id,nodeId,{timeout:8000});}
    catch(error){t.diagnostic(JSON.stringify({treeId,treePath,nodeId,url:target.url(),state:await target.evaluate(()=>({selected:typeof selectedId==='undefined'?null:selectedId,workspace:typeof activeSubtreePath==='undefined'?null:activeSubtreePath,status:document.querySelector('#saveState')?.textContent,body:document.body.innerText.slice(-2000)})),errors}));throw error;}
    const url=new URL(target.url());assert.equal(url.searchParams.get('tree'),treeId);assert.equal(url.searchParams.get('subtree'),subtree);
    assert.equal(await target.evaluate(()=>activeSubtreePath),subtree||'');
    if(subtree==='subtrees/deep.md'){
      await target.evaluate(()=>exitSubtreeWorkspace());
      assert.equal(await target.evaluate(()=>activeSubtreePath),'subtrees/N1.md');
      await target.evaluate(()=>exitSubtreeWorkspace());assert.equal(await target.evaluate(()=>workspaceMode),'main');
    }
    await target.close();
  }
  await page.goto(base+'/?tree=method');
  await page.waitForFunction(()=>typeof nodes!=='undefined'&&nodes.some(n=>n.id==='ROOT'));
  // Use the actual dialogue renderer and delegated click handler, without a model request.
  await page.evaluate(()=>{document.querySelector('#navigation-fixture')?.remove();const run={id:'fixture',status:'completed',treeId:'method',treePath:'task-tree.md',nodeId:'ROOT',messages:[]};directRunStates.set('fixture',run);activeDirectRunId='fixture';renderDirectRunDialog();document.querySelector('#directRunDialog').showModal();});
  const actions=page.locator('.directRunResultActions');await actions.waitFor();
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:900});
    const controls=actions.locator('.directRunResultAction');assert.equal(await controls.count(),2);
    for(const control of await controls.all()){
      const metrics=await control.evaluate(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return {left:r.left,right:r.right,height:r.height,radius:s.borderRadius,decoration:s.textDecorationLine};});
      assert.ok(metrics.left>=0&&metrics.right<=width&&metrics.height>=36,JSON.stringify(metrics));assert.notEqual(metrics.radius,'0px');assert.equal(metrics.decoration,'none');
    }
    await actions.locator('a').focus();assert.equal(await actions.locator('a').evaluate(el=>getComputedStyle(el).outlineStyle),'solid');
    await actions.scrollIntoViewIfNeeded();
    await page.screenshot({path:`/tmp/source-tree-actions-${width}.png`});
  }
  await actions.locator('[data-delivery-run]').click();await page.locator('.candidateDeliveryDialog[open]').waitFor();
  assert.deepEqual(errors,[]);assert.deepEqual(badSubtreeRequests,[]);
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),main,'navigation must not change GraphState or business files');
  // Run history remains directly accessible without adding process nodes to
  // the business canvas; successful siblings survive an interrupted run.
  const run={id:'visible-browser',status:'running',finalReviewOnly:true,
    sourceTree:{id:'method',path:'task-tree.md'},sourceSelection:{nodeId:'ROOT'},
    jobs:['a','b'].map(taskId=>({taskId,nodeId:'ROOT',title:'随访分支'+taskId,instruction:'实现随访',dependsOn:[]}))};
  await materializeParallelBranches(root,run);
  const job=run.jobs[0],file=path.join(root,job.subtreeFile);
  await writeFile(file,patchNodeFields(await readFile(file,'utf8'),job.executionNodeId,{CurrentResult:'随访提醒已完成，真实短信尚待验证。'}).markdown);
  job.status='completed';run.jobs[1].status='failed';
  await recordParallelBranchResults(root,run);
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),main);
  await page.goto(base+'/?tree=method');
  await page.waitForFunction(()=>typeof nodes!=='undefined'&&nodes.some(n=>n.id==='ROOT'));
  assert.equal(await page.evaluate(()=>nodes.some(node=>node.id.startsWith('P_'))),false);
  await page.evaluate(value=>{codexParallelRun=value;},run);
  await page.evaluate(()=>document.querySelector('#parallelOpenTree').click());
  await page.waitForFunction(target=>typeof activeSubtreePath!=='undefined'&&activeSubtreePath===target.path&&!workspaceSwitchInFlight&&nodes.some(node=>node.id===target.node),{path:run.branchTree.path,node:job.executionNodeId});
  assert.equal(await page.evaluate(()=>viewTreeId),'method');
  await page.evaluate(async id=>{await enterSubtreeWorkspace(nodes.find(n=>n.id===id));},job.executionNodeId);
  assert.equal(await page.evaluate(()=>activeSubtreePath),job.subtreeFile);
  assert.match(await page.locator('#graphCanvas').textContent(),/随访/);
  assert.match(await page.evaluate(()=>lastLoadedMarkdown),/随访提醒已完成，真实短信尚待验证/);
  await page.evaluate(async()=>{await exitSubtreeWorkspace();await exitSubtreeWorkspace();});
  assert.equal(await page.evaluate(()=>workspaceMode),'main');
  assert.equal(await page.evaluate(()=>viewTreeId),'method');
  await page.evaluate(value=>{codexParallelRun=value;},run);
  await page.evaluate(()=>document.querySelector('#parallelOpenTree').click());
  await page.waitForFunction(target=>typeof activeSubtreePath!=='undefined'&&activeSubtreePath===target.path&&!workspaceSwitchInFlight&&nodes.some(node=>node.id===target.node),{path:run.branchTree.path,node:job.executionNodeId});
  assert.equal(new URL(page.url()).searchParams.get('tree'),'method');
  await page.evaluate(value=>{codexParallelRun=value;},run);
  await page.evaluate(()=>document.querySelector('#parallelOpenSourceTree').click());
  await page.waitForFunction(()=>typeof selectedId!=='undefined'&&selectedId==='ROOT'&&workspaceMode==='main');
  // Returning to a task launched inside a folded source keeps that source view.
  const nested={...run,sourceTree:{id:'method',path:'subtrees/N1.md'},sourceSelection:{nodeId:'N1_A'},
    branchTree:{...run.branchTree,sourceLink:{path:'subtrees/N1.md',nodeId:'N1_A'}}};
  await page.evaluate(value=>{codexParallelRun=value;},nested);
  await page.evaluate(()=>document.querySelector('#parallelOpenSourceTree').click());
  await page.waitForFunction(()=>typeof activeSubtreePath!=='undefined'&&activeSubtreePath==='subtrees/N1.md'&&selectedId==='N1_A');
  assert.deepEqual(errors,[]);

});

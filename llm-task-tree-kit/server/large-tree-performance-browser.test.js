import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {findChromium} from './graph-render.js';

// Use real cards/CSS, not just a timer around mocked geometry. LayoutCount
// catches write/read/write thrashing independently of machine speed.
test('1000-node canvas measures in bounded layout passes and remains interactive',{timeout:60000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'large-tree-performance-'));
 const markdown='# LLM Task Graph\n'+Array.from({length:1000},(_,i)=>`## N${i} - 主题 ${i}\n- Position: ${(i%25)*520}, ${Math.floor(i/25)*500}\n- Problem: 如何在大树中保持输入、拖动和缩放流畅？\n- Approach: 只测量变化的节点，将布局读写分批执行。\n- CurrentResult: 该主题可以单独阅读。\n`).join('')+'# GraphState\n- Current: N0\n- Next: N0\n# Edges\n';
 await writeFile(path.join(root,'task-tree.md'),markdown);
 const source=path.resolve(import.meta.dirname,'..');
 const child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'missing.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'missing.json')},stdio:['ignore','pipe','pipe']});
 let log='',err='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>err+=b);
 t.after(async()=>{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await rm(root,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(err||log)),12000);child.stdout.on('data',()=>{const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('error',reject);});
 const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
 const browser=await chromium.launch({headless:true,executablePath:findChromium()});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/api/**',route=>route.request().method()==='GET'?route.continue():route.abort());
 await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready'&&nodes.length===1000);
 await page.evaluate(async()=>{clearInterval(reloadTimer);document.querySelector('#projectOverviewDialog')?.close();nodeCardCompact=true;graphView.scale=1;renderTree();await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});
 const cdp=await page.context().newCDPSession(page);await cdp.send('Performance.enable');
 const metric=async()=>Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
 await page.evaluate(()=>{graphView.scale=1;applyGraphTransform();measureRenderedCompactNodes();void els.nodesLayer.offsetHeight;});
 let before=await metric();
 const measured=await page.evaluate(()=>{
  for(const el of els.nodesLayer.querySelectorAll('.compactCard'))renderedCompactNodeKeys.delete(el);
  const descriptor=Object.getOwnPropertyDescriptor(Element.prototype,'scrollHeight');let reads=0;
  Object.defineProperty(Element.prototype,'scrollHeight',{...descriptor,get(){if(this.matches('.compactCard'))reads++;return descriptor.get.call(this);}});
  const start=performance.now();
  try{measureRenderedCompactNodes();void els.nodesLayer.offsetHeight;return {ms:performance.now()-start,cached:renderedCompactNodeSizes.size,reads,mode:semanticZoomMode()};}
  finally{Object.defineProperty(Element.prototype,'scrollHeight',descriptor);}
 });
 let after=await metric();
 const detailLayouts=after.LayoutCount-before.LayoutCount;
 assert.ok(detailLayouts<=3,`1000 detail cards must use bounded layout passes, got ${detailLayouts}`);
 assert.equal(measured.mode,'detail');
 assert.equal(measured.reads,1000,'the real detailed layout path was exercised');
 assert.equal(measured.cached,1000);
 before=await metric();
 await page.evaluate(()=>{for(let i=0;i<20;i++)measureRenderedCompactNodes();void els.nodesLayer.offsetHeight;});
 after=await metric();assert.equal(after.LayoutCount-before.LayoutCount,0,'unchanged measurements never force layout');
 // Panning changes only the transform; the same editor and selection survive.
 await page.evaluate(()=>{const draft=document.createElement('textarea');draft.id='performance-draft';draft.value='输入不能被大树拖动打断';document.body.append(draft);draft.focus();draft.setSelectionRange(2,5);window.largeTreeDraft=draft;});
 await page.evaluate(async()=>{for(let i=0;i<12;i++){graphView.x-=100;graphView.y+=75;applyGraphTransform();await new Promise(r=>requestAnimationFrame(r));}});
 assert.equal(await page.evaluate(()=>document.activeElement===largeTreeDraft&&largeTreeDraft.value==='输入不能被大树拖动打断'&&largeTreeDraft.selectionStart===2&&largeTreeDraft.selectionEnd===5),true);
 await page.evaluate(()=>{largeTreeDraft.remove();graphView.scale=.2;applyGraphTransform();measureRenderedCompactNodes();});
 assert.equal(await page.evaluate(()=>[...els.nodesLayer.querySelectorAll('.compactCard')].every(el=>el.style.height==='188px')),true);
 await page.evaluate(()=>{graphView.scale=1;applyGraphTransform();measureRenderedCompactNodes();});
 assert.equal(await page.evaluate(()=>[...els.nodesLayer.querySelectorAll('.compactCard')].every(el=>parseFloat(el.style.height)>188)),true,'returning from overview restores detailed card sizing');
 // Rebuilds and a changed title must not reuse a stale DOM measurement.
 await page.evaluate(()=>{nodes[4].title='这是重新编辑后的标题';renderTree();});
 assert.match(await page.locator('[data-node-id="N4"] .nodeTitle').textContent(),/重新编辑/);
 assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),markdown,'benchmark never writes the tree');
 assert.deepEqual(errors,[]);
 t.diagnostic(JSON.stringify({nodes:1000,detailLayouts,measureMs:measured.ms,repeatLayouts:0}));
});

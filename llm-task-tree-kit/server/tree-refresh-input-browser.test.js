import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {findChromium} from './graph-render.js';

const section=(id,title,extra='')=>`## ${id} - ${title}\n- Position: ${id==='A'?'80, 80':'500, 80'}\n- Problem: 保留输入并显示更新\n- CurrentResult: 原内容\n${extra}\n`;
const graph=(sections,root='A')=>'# LLM Task Graph\n'+sections+`# GraphState\n- Current: ${root}\n- Next: ${root}\n# Edges\n`;

test('automatic subtree and summary updates never replace an active editor or interrupt IME',{timeout:45000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'tree-input-refresh-'));
 await mkdir(path.join(root,'subtrees'));
 const main=graph(section('ROOT','主树')+section('A','输入主题','- SubtreeFile: subtrees/A.md\n- SubtreeCount: 2\n- Folded: true'),'ROOT');
 const subtree=graph(section('A','输入主题')+section('B','子主题','- SubtreeFile: subtrees/B.md\n- Folded: true'));
 await writeFile(path.join(root,'task-tree.md'),main);
 await writeFile(path.join(root,'subtrees/A.md'),subtree);
 await writeFile(path.join(root,'subtrees/B.md'),graph(section('B','子主题'),'B'));
 const source=path.resolve(import.meta.dirname,'..');
 const child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'missing.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'missing.json')},stdio:['ignore','pipe','pipe']});
 let log='',err='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>err+=b);
 t.after(async()=>{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await rm(root,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(err||log)),12000);child.stdout.on('data',()=>{const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});});
 const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
 const browser=await chromium.launch({headless:true,executablePath:findChromium()});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
 await page.evaluate(async()=>{
  clearInterval(reloadTimer);document.querySelector('#projectOverviewDialog')?.close();
  await refreshSubtreePresentations();
  await enterSubtreeWorkspace(nodes.find(n=>n.id==='A'));
  await refreshSubtreePresentations();openFocusLens('A');
 });
 const input=page.locator('.focusLensNextIdeaInput');
 await input.fill('正在输入，不能刷新丢失');
 await page.evaluate(async()=>{await saveTree();window.inputBeforeRefresh=document.activeElement;window.inputBeforeRefresh.setSelectionRange(2,6);});
 await writeFile(path.join(root,'subtrees/A.md'),subtree.replaceAll('原内容','后台已更新'));
 await page.evaluate(()=>pollTreeChanges());
 assert.equal(await input.evaluate(el=>el===window.inputBeforeRefresh&&document.activeElement===el),true,'background file poll must not replace the focused editor even after autosave');
 assert.equal(await input.inputValue(),'正在输入，不能刷新丢失');
 assert.deepEqual(await input.evaluate(el=>[el.selectionStart,el.selectionEnd]),[2,6]);
 await page.evaluate(()=>refreshSubtreePresentations());
 assert.equal(await input.evaluate(el=>el===window.inputBeforeRefresh&&document.activeElement===el),true,'asynchronous subtree summary must also defer its repaint');
 // A response started before typing must not apply after the editor gains focus.
 let release;const responseReady=new Promise(resolve=>release=resolve);
 await page.route('**/api/subtree-file?path=subtrees%2FA.md&t=*',async route=>{await responseReady;await route.fulfill({json:{markdown:subtree.replaceAll('原内容','请求中更新')}});});
 await page.evaluate(()=>{document.activeElement.blur();window.delayedTreePoll=pollTreeChanges();});
 await input.focus();release();await page.evaluate(()=>window.delayedTreePoll);
 assert.equal(await input.evaluate(el=>el===window.inputBeforeRefresh&&document.activeElement===el),true,'network response must recheck active editing');
 await page.unroute('**/api/subtree-file?path=subtrees%2FA.md&t=*');
 // Chinese composition stays protected even during a transient focus change.
 await input.dispatchEvent('compositionstart',{data:'中'});
 await input.evaluate(el=>el.blur());
 await page.evaluate(()=>pollTreeChanges());
 assert.equal(await input.evaluate(el=>el===window.inputBeforeRefresh),true,'IME composition must finish before applying a new tree');
 await input.dispatchEvent('compositionend',{data:'中'});
 await page.evaluate(()=>pollTreeChanges());
 await page.waitForFunction(()=>nodes.find(n=>n.id==='A')?.currentResult==='后台已更新');
 assert.equal(await page.evaluate(()=>selectedId),'A');
 assert.doesNotMatch(await page.locator('#saveState').textContent(),/已从.*刷新/);
 // The ordinary timer must resume syncing after editing, without another user action.
 await page.evaluate(async()=>{closeFocusLens({locate:false});await exitSubtreeWorkspace();selectedId='A';openFocusLens('A');});
 const mainInput=page.locator('.focusLensNextIdeaInput');
 await mainInput.fill('主树输入也应保留');
 await page.evaluate(async()=>{await saveTree();window.mainEditor=document.activeElement;reloadTimer=setInterval(()=>void pollTreeChanges(),100);});
 const savedMain=await readFile(path.join(root,'task-tree.md'),'utf8');
 await writeFile(path.join(root,'task-tree.md'),savedMain.replaceAll('原内容','主树后台更新'));
 await page.evaluate(()=>pollTreeChanges());
 assert.equal(await mainInput.evaluate(el=>el===window.mainEditor&&document.activeElement===el),true);
 await mainInput.evaluate(el=>el.blur());
 await page.waitForFunction(()=>nodes.find(n=>n.id==='ROOT')?.currentResult==='主树后台更新');
 assert.equal(await page.evaluate(()=>selectedId),'A','automatic refresh preserves the selected node');
 // Chat drafts are also protected, including a focused textarea outside the tree.
 await page.evaluate(()=>{closeFocusLens({locate:false});const draft=document.createElement('textarea');draft.id='refresh-test-chat-draft';document.body.append(draft);draft.value='聊天草稿';draft.focus();draft.setSelectionRange(1,3);window.chatDraft=draft;});
 await writeFile(path.join(root,'task-tree.md'),savedMain.replaceAll('原内容','聊天时后台更新'));
 await page.evaluate(()=>pollTreeChanges());
 assert.equal(await page.evaluate(()=>document.activeElement===window.chatDraft&&chatDraft.value==='聊天草稿'&&chatDraft.selectionStart===1&&chatDraft.selectionEnd===3),true);
 assert.equal(await page.evaluate(()=>nodes.find(n=>n.id==='ROOT').currentResult),'主树后台更新');
 await page.evaluate(()=>chatDraft.blur());
 await page.waitForFunction(()=>nodes.find(n=>n.id==='ROOT')?.currentResult==='聊天时后台更新');
 await page.evaluate(()=>clearInterval(reloadTimer));
 assert.doesNotMatch(await page.locator('#saveState').textContent(),/已从.*刷新/);
 // Drag a selected node across the old zero-coordinate wall in both axes.
 await page.evaluate(()=>{selectedId='A';nodes.find(n=>n.id==='A').x=10;nodes.find(n=>n.id==='A').y=10;graphView.x=450;graphView.y=350;graphView.scale=1;renderTree();});
 let card=page.locator('.graphNode[data-node-id="A"]');
 const box=await card.boundingBox();
 await page.mouse.move(box.x+box.width/2,box.y+box.height-8);await page.mouse.down();await page.mouse.move(box.x+box.width/2-90,box.y+box.height-98,{steps:5});await page.mouse.up();
 assert.equal(await page.evaluate(()=>nodes.find(n=>n.id==='A').x<0&&nodes.find(n=>n.id==='A').y<0),true,'node can cross the origin in both directions');
 assert.equal(await page.evaluate(()=>{const n=parseMarkdown(workspaceMarkdown()).nodes.find(n=>n.id==='A');return n.x<0&&n.y<0;}),true,'negative positions survive serialization');
 assert.equal(await card.isVisible(),true,'nodes remain visible beyond the canvas origin');
 const negative=await page.evaluate(()=>{const n=nodes.find(n=>n.id==='A');return [n.x,n.y];});
 await page.evaluate(()=>renderTree());
 assert.deepEqual(await page.evaluate(()=>{const n=nodes.find(n=>n.id==='A');return [n.x,n.y];}),negative,'redraw must not auto-arrange a manually moved node');
 // Editing has an explicit exit and the summary switch also closes it.
 await page.evaluate(()=>{nodes.find(n=>n.id==='A').x=100;nodes.find(n=>n.id==='A').y=100;graphView.x=0;graphView.y=0;renderTree();});
 card=page.locator('.graphNode[data-node-id="A"]');
 await card.locator('.nodeTitle').dblclick();
 await card.getByRole('button',{name:'完成编辑'}).click();
 assert.equal(await card.locator('.titleInput').count(),0);
 await card.locator('.nodeTitle').dblclick();
 await page.locator('#nodeCardCompactBtn').dispatchEvent('click');
 assert.equal(await card.locator('.titleInput').count(),0);
 // Trackpad-sized deltas accumulate smoothly and wheel directions are symmetric.
 const scales=await page.evaluate(()=>{
   graphView.scale=1;applyGraphTransform();
   const box=els.graphViewport.getBoundingClientRect(),opts={bubbles:true,cancelable:true,clientX:box.left+100,clientY:box.top+100};
   for(let i=0;i<10;i++)els.graphViewport.dispatchEvent(new WheelEvent('wheel',{...opts,deltaY:1}));
   const fine=graphView.scale;
   for(let i=0;i<10;i++)els.graphViewport.dispatchEvent(new WheelEvent('wheel',{...opts,deltaY:-1}));
   const restored=graphView.scale;
   els.graphViewport.dispatchEvent(new WheelEvent('wheel',{...opts,deltaY:0}));
   const zero=graphView.scale;graphView.scale=.05;
   els.graphViewport.dispatchEvent(new WheelEvent('wheel',{...opts,deltaY:-1}));
   return {fine,restored,zero,fromFit:graphView.scale};
 });
 assert.ok(scales.fine>.97&&scales.fine<1);assert.ok(Math.abs(scales.restored-1)<1e-9);assert.equal(scales.zero,scales.restored);
 assert.ok(scales.fromFit>.05&&scales.fromFit<.051,'zoom must not jump after fitting a large tree');
 const sensitivity=await page.evaluate(()=>{
   const slider=document.querySelector('#zoomSensitivity');
   const measure=value=>{slider.value=String(value);slider.dispatchEvent(new Event('input',{bubbles:true}));graphView.scale=1;
     els.graphViewport.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:20}));return graphView.scale;};
   return {slow:measure(50),fast:measure(300),label:document.querySelector('#zoomSensitivityValue').textContent,stored:localStorage.getItem('taskTree.zoomSensitivity')};
 });
 assert.ok(sensitivity.fast<sensitivity.slow,'higher sensitivity produces more zoom for the same gesture');
 assert.equal(sensitivity.label,'300%');assert.equal(sensitivity.stored,'3');
 await page.reload();await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
 await page.evaluate(()=>clearInterval(reloadTimer));
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 assert.equal(await page.locator('#zoomSensitivity').inputValue(),'300','sensitivity survives reload');
 await page.evaluate(()=>{graphView.x=0;graphView.y=0;graphView.scale=1;applyGraphTransform();});
 const blank=await page.evaluate(()=>{const r=els.graphViewport.getBoundingClientRect();
   for(let y=Math.max(r.top+130,100);y<Math.min(r.bottom-130,innerHeight-130);y+=50)
     for(let x=Math.max(r.left+130,100);x<Math.min(r.right-130,innerWidth-130);x+=50){
       const e=document.elementFromPoint(x,y);if([els.graphViewport,els.graphCanvas,els.edges,els.nodesLayer].includes(e))return {x,y};
     }return null;});
 assert.ok(blank,'a visible blank area is available for panning');
 await page.mouse.move(blank.x,blank.y);
 await page.mouse.down();await page.mouse.move(blank.x-80,blank.y-80,{steps:4});await page.mouse.up();
 assert.equal(await page.evaluate(()=>graphView.x<0&&graphView.y<0),true,'blank canvas can pan in both directions');
 assert.deepEqual(errors,[]);
});

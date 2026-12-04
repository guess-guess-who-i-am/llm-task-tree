import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {findChromium} from './graph-render.js';
const source=path.resolve(import.meta.dirname,'..');
const section=(id,title,extra='')=>`## ${id} - ${title}\n- Completion: 进行中\n- Problem: ${title}的具体输入、职责与完成标准是什么？\n- CurrentResult: ${title}已保留可核对的资料，实际效果仍待验证。\n${extra}\n`;
const main='# LLM Task Graph\n'+section('ROOT','医院研究全景')+Array.from({length:33},(_,i)=>section('N'+i,`${String(i+1).padStart(2,'0')} ${['项目申请','受理与审查','患者知情同意','经费与合同','药物与标本','研究收尾'][i%6]}`,i<3?`- SubtreeFile: subtrees/N${i}.md\n- SubtreeCount: 4\n- Folded: true`:'' )).join('')+'# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n'+Array.from({length:33},(_,i)=>`## E${i}\n- Endpoints: ROOT, N${i}\n`).join('');
const shell='# LLM Task Graph\n## S - 本轮并行任务\n- CurrentResult: 本轮 1 个分支\n## C - 真实研究主题\n- SubtreeFile: subtrees/deep.md\n# GraphState\n- Current: S\n- Next: S\n# Edges\n## ES\n- Endpoints: S, C\n';
test('overview fits wide fanout, shows content consistently, and skips empty shells without losing the parent',{timeout:60000},async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tree-readable-'));await mkdir(path.join(dir,'subtrees'));
 await writeFile(path.join(dir,'task-tree.md'),main);
 for(let i=0;i<3;i++)await writeFile(path.join(dir,`subtrees/N${i}.md`),'# LLM Task Graph\n'+section('N'+i,'已填写的具体主题'+i)+section('A'+i,'原始研究依据'+i)+'# GraphState\n- Current: N'+i+'\n- Next: N'+i+'\n# Edges\n## EA\n- Endpoints: N'+i+', A'+i+'\n');
 await writeFile(path.join(dir,'subtrees/shell.md'),shell);
 await writeFile(path.join(dir,'subtrees/deep.md'),'# LLM Task Graph\n'+section('C','真实研究主题')+section('D','真实研究证据')+'# GraphState\n- Current: C\n- Next: C\n# Edges\n## ED\n- Endpoints: C, D\n');
 await mkdir(path.join(dir,'trees'));
 const reference='# LLM Task Graph\n## ROOT - 独立参考树\n## REF - 参考主题\n- SubtreeFile: subtrees/REF.md\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n## ER\n- Endpoints: ROOT, REF\n';
 const referenceParent='# LLM Task Graph Subtree\n> Fold root: REF\n## REF - 参考主题\n## LEAF - 旧题目\n- SubtreeFile: subtrees/LEAF.md\n# GraphState\n- Current: REF\n- Next: REF\n# Edges\n## EL\n- Endpoints: REF, LEAF\n';
 await writeFile(path.join(dir,'trees/reference.md'),reference);await writeFile(path.join(dir,'subtrees/REF.md'),referenceParent);
 await writeFile(path.join(dir,'subtrees/LEAF.md'),'# LLM Task Graph\n'+section('LEAF','已有叶子内容')+'# GraphState\n- Current: LEAF\n- Next: LEAF\n# Edges\n');
 await writeFile(path.join(dir,'task-trees.json'),JSON.stringify({schema:'task-tree-registry/v1',activeMethod:'method',trees:[{id:'method',role:'method',title:'方法',path:'task-tree.md'},{id:'reference',role:'reference',title:'参考',path:'trees/reference.md'}]}));
 const child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:dir,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(dir,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(dir,'missing.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(dir,'missing.json')},stdio:['ignore','pipe','pipe']});
 let log='',err='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>err+=b);
 t.after(async()=>{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await rm(dir,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(err||log)),12000);child.stdout.on('data',()=>{const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});});
 const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
 const browser=await chromium.launch({headless:true,executablePath:findChromium()});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
 await page.evaluate(()=>document.querySelector('#projectOverviewDialog')?.close());
 await page.evaluate(()=>{graphView.scale=.5;applyGraphTransform();layoutAsTree({silent:true,skipFitView:true});fitGraphToViewport(28);});
 await page.waitForTimeout(150);
 const metrics=await page.evaluate(()=>{
  const viewport=els.graphViewport.getBoundingClientRect();
  return [...document.querySelectorAll('.graphNode')].map(el=>{const r=el.getBoundingClientRect(),title=el.querySelector('.nodeMacroTitle'),heading=title.getBoundingClientRect();return {id:el.dataset.nodeId,within:r.left>=viewport.left-1&&r.top>=viewport.top-1&&r.right<=viewport.right+1&&r.bottom<=viewport.bottom+1,height:el.offsetHeight,hasSummary:!!el.querySelector('.nodeMacroText'),titleSize:getComputedStyle(title).fontSize,textAlign:getComputedStyle(title).textAlign,centerX:Math.abs((heading.left+heading.right-r.left-r.right)/2),centerY:Math.abs((heading.top+heading.bottom-r.top-r.bottom)/2)};});
 });
 assert.equal(metrics.length,34);assert.ok(metrics.every(m=>m.within),JSON.stringify(metrics.filter(m=>!m.within)));
 assert.equal(new Set(metrics.map(m=>m.height)).size,1);assert.ok(metrics.every(m=>!m.hasSummary));
 assert.ok(metrics.every(m=>m.centerX<1&&m.centerY<1&&m.textAlign==='center'),JSON.stringify(metrics));
 assert.ok(metrics.every(m=>parseFloat(m.titleSize)<=22));
 const longTitle='修订可迁移历史能力包与条件化方法，实现模型条件选择与多文件实际复用';
 await page.evaluate(title=>{
  const node=nodes.find(n=>n.id==='N3');node.title=title;node.problem='';node.currentResult='';
  renderTree();
 },longTitle);
 const compactHeading=await page.locator('[data-node-id="N3"] .nodeMacroTitle').evaluate(el=>({
  fullTitle:el.title,clamp:getComputedStyle(el).webkitLineClamp,
  height:el.offsetHeight,lineHeight:parseFloat(getComputedStyle(el).lineHeight),
  centered:(()=>{const h=el.getBoundingClientRect(),c=el.closest('.graphNode').getBoundingClientRect();return Math.abs(h.top+h.height/2-c.top-c.height/2)<1&&Math.abs(h.left+h.width/2-c.left-c.width/2)<1;})()
 }));
 assert.equal(compactHeading.fullTitle,longTitle);
 assert.equal(compactHeading.clamp,'3');
 assert.ok(compactHeading.height>compactHeading.lineHeight+1);
 assert.ok(compactHeading.height<=compactHeading.lineHeight*3+1);
 assert.equal(compactHeading.centered,true);
 assert.equal(await page.locator('[data-node-id="N3"] .nodeMacroText').count(),0);
 const explanation={notes:'因为工具成功不等于任务推进，所以需要区分评价目标。',metrics:'读者能区分步骤对错与指定模型续跑成功率。',problem:'过程评价器到底学什么？'.repeat(15),currentResult:'人工标签表示局部对错；续跑标签表示指定模型和预算下能否完成。'.repeat(9)+'\n保留这个末尾的适用边界。'};
 await page.evaluate(fields=>Object.assign(nodes.find(n=>n.id==='N3'),fields),explanation);
 await page.evaluate(()=>openFocusLens('N3'));
 assert.ok((await page.locator('#focusLens').innerText()).includes(longTitle));
 for(const value of Object.values(explanation))assert.ok((await page.locator('#focusLens').innerText()).includes(value),'essential explanations must remain visible and complete');
 assert.ok(await page.locator('.focusLensField--result p').evaluate(el=>parseFloat(getComputedStyle(el).fontSize)>=16));
 assert.equal(await page.locator('.focusLensDetails').innerText().then(t=>t.includes(explanation.metrics)),false,'success criteria belong with the explanation');

 await page.evaluate(()=>closeFocusLens({locate:false}));
 // Centered long headings must leave the status and subtree entry readable.
 const footerSpacing=await page.evaluate(()=>{
  const card=document.querySelector('[data-node-id="N0"]');
  card.querySelector('.nodeMacroTitle').textContent='按功能推荐可复用的中文全站设计并明确每项方案的适用范围与证据'.repeat(3);
  const title=card.querySelector('.nodeMacroTitle').getBoundingClientRect();
  const meta=card.querySelector('.nodeMacroMeta').getBoundingClientRect();
  const entry=card.querySelector('.subtreeNavigation').getBoundingClientRect();
  return {titleBeforeFooter:title.bottom<=Math.min(meta.top,entry.top),noSummary:!card.querySelector('.nodeMacroText')};
 });
 assert.deepEqual(footerSpacing,{titleBeforeFooter:true,noSummary:true});
 // A completed folded card with no factual summary still anchors its footer to the card.
 const completedFooter=await page.evaluate(()=>{
  const node=nodes.find(n=>n.id==='N0');node.completion='已完成';node.currentResult='';node.problem='';
  const root=subtreePresentations.get(node.subtreeFile)?.nodes.find(n=>n.id==='N0');
  if(root){root.currentResult='';root.problem='';}
  renderTree();
  const card=document.querySelector('[data-node-id="N0"]');const bounds=card.getBoundingClientRect();
  const title=card.querySelector('.nodeMacroTitle').getBoundingClientRect();
  const meta=card.querySelector('.nodeMacroMeta').getBoundingClientRect();
  const entry=card.querySelector('.subtreeNavigation').getBoundingClientRect();
  return {noFakeSummary:!card.querySelector('.nodeMacroText'),metaBelowTitle:meta.top>title.bottom,
   entryAtBottom:entry.top>bounds.top+bounds.height*.6&&entry.bottom<=bounds.bottom,
   metaAtBottom:meta.top>bounds.top+bounds.height*.6&&meta.bottom<=bounds.bottom};
 });
 assert.deepEqual(completedFooter,{noFakeSummary:true,metaBelowTitle:true,entryAtBottom:true,metaAtBottom:true});
 await page.evaluate(()=>renderTree());
 await page.screenshot({path:path.resolve('docs/tree-readability-20261116/wide-desktop.png')});
 // Existing bad parent labels consume real subtree root content. No source write is needed.
 await page.evaluate(()=>{nodes.find(n=>n.id==='N0').title='<填写你的项目目标>的执行分支';renderTree();});
 await page.evaluate(()=>refreshSubtreePresentations());
 assert.match(await page.locator('[data-node-id="N0"] .nodeMacroTitle').textContent(), /已填写的具体主题0/, JSON.stringify(await page.evaluate(()=>({links:nodes.slice(0,4).map(n=>n.subtreeFile),cached:[...subtreePresentations.keys()],raw:subtreePresentations.get('subtrees/N0.md'),title:document.querySelector('[data-node-id="N0"] .nodeMacroTitle')?.textContent}))));
 await page.evaluate(()=>{openFocusLens('N0');});
 assert.match(await page.locator('#focusLensBody').innerText(),/已填写的具体主题0/);
 await page.evaluate(()=>closeFocusLens({locate:false}));
 const before=await page.evaluate(()=>({ids:nodes.map(n=>n.id),focus:[currentFocusId,nextFocusId]}));
 await page.evaluate(async()=>{const node={id:'S',title:'本轮并行任务',folded:true,subtreeFile:'subtrees/shell.md'};await enterSubtreeWorkspace(node);});
 assert.equal(await page.evaluate(()=>activeSubtreePath),'subtrees/deep.md');
 assert.match(await page.locator('#graphCanvas').innerText(),/真实研究证据/);
 await page.evaluate(()=>exitSubtreeWorkspace());
 assert.deepEqual(await page.evaluate(()=>({ids:nodes.map(n=>n.id),focus:[currentFocusId,nextFocusId]})),before);
 await page.setViewportSize({width:390,height:844});
 await page.evaluate(()=>{fitGraphToViewport(16);openFocusLens('N1');});
 assert.ok(await page.locator('#focusLens').evaluate(el=>el.getBoundingClientRect().right<=390));
 await page.screenshot({path:path.resolve('docs/tree-readability-20261116/focus-mobile.png')});
 // A raw save synchronizes its real immediate parent on the selected tree.
 const beforeMain=await readFile(path.join(dir,'task-tree.md'),'utf8');
 const updatedLeaf='# LLM Task Graph\n'+section('LEAF','新的独立主题')+'# GraphState\n- Current: LEAF\n- Next: LEAF\n# Edges\n';
 const save=await fetch(base+'/api/subtree-file',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:'reference',path:'subtrees/LEAF.md',markdown:updatedLeaf,reason:'验证独立树和嵌套父入口同步'})});
 const receipt=await save.json();assert.equal(save.status,200,JSON.stringify(receipt));
 assert.ok(receipt.parentChanges.some(change=>change.path==='subtrees/REF.md'));
 assert.match(await readFile(path.join(dir,'subtrees/REF.md'),'utf8'),/LEAF - 新的独立主题/);
 assert.equal(await readFile(path.join(dir,'trees/reference.md'),'utf8'),reference);
 assert.equal(await readFile(path.join(dir,'task-tree.md'),'utf8'),beforeMain);
 assert.deepEqual(errors,[]);
 await writeFile(path.resolve('docs/tree-readability-20261116/browser-metrics.json'),JSON.stringify(metrics,null,2));
});

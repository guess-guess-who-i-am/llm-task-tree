import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,readFile,mkdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {TREE_READING_OUTLINE} from './tree-reading.js';
import {findChromium} from './graph-render.js';
import {readRequestText} from './test-request-body.js';

test('reading annotations keep independent conversations, collapse, persist, delete and preserve node discussions', {timeout:60000}, async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'selection-background-'));
 const source='# LLM Task Graph\n## ROOT - 并发预约\n- Position: 80,80\n- Problem: 两个人同时预约怎么办？\n- Notes: 保存时原子占用时段。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 await writeFile(path.join(root,'task-tree.md'),source.replace('- Notes: 保存时原子占用时段。','- Notes: 保存时原子占用时段。计分依据见 research/rules.json。'));
 await mkdir(path.join(root,'research'));await writeFile(path.join(root,'research/rules.json'),JSON.stringify({atomicRule:'UNIQUE_SLOT_EVIDENCE',background:'背景'.repeat(70000),detail:'DEEP_READING_EVIDENCE：缺题不能插补'}));
 const pending=[],calls=[];let discoveryRound=0;
 const provider=http.createServer(async(req,res)=>{
  if(req.method==='GET'){res.setHeader('content-type','application/json');res.end('{"data":[]}');return;}
  const raw=await readRequestText(req);const body=JSON.parse(raw);calls.push(body);
  const selection=body.messages.some(message=>/请围绕所选原文|请按要求改写所选原文/.test(message.content));let answer;
  if(selection){
   if(discoveryRound===0){discoveryRound++;answer=JSON.stringify({tool:'reading_search',query:'DEEP_READING_EVIDENCE'});}
   else if(discoveryRound===1){discoveryRound++;const hit=body.messages.flatMap(m=>{try{return JSON.parse(m.content).hits||[];}catch{return [];}})[0];assert.ok(hit);answer=JSON.stringify({tool:'reading_read',key:hit.key,offset:hit.offset,limit:2048});}
   else answer=await new Promise(resolve=>pending.push({resolve,request:body}));
  }else answer=JSON.stringify({title:'怎样避免并发冲突',sections:TREE_READING_OUTLINE.map(({id,title})=>({id,title,markdown:`章节 ${id}：保存时原子占用时段，让同一时段只有一个预约成功。`,sourceRefs:['task-tree.md#ROOT'],dependsOn:[]}))});
  res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:answer}}]}));
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
 await writeFile(path.join(root,'model-agents.json'),JSON.stringify({models:[{id:'fixture',name:'测试模型',baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,apiKey:'fixture-only',model:'fixture-model',enabled:true}]}));
 const kit=path.resolve(import.meta.dirname,'..');
 const child=spawn(process.execPath,[path.join(kit,'server.js')],{cwd:kit,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),MODEL_AGENT_IDS:'main',MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}/v1`,MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture-model'},stdio:['ignore','pipe','pipe']});
 let output='',errors='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>errors+=b);
 t.after(async()=>{for(const request of pending)request.resolve('fixture cleanup');provider.closeAllConnections();provider.close();if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await rm(root,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(Error(errors||output)),12000);child.stdout.on('data',()=>{const match=output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timeout);resolve(match[1]);}});child.once('error',reject);});
 const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
 const browser=await chromium.launch({headless:true,executablePath:findChromium()});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),pageErrors=[];page.on('pageerror',e=>pageErrors.push(e.message));
 const ready=async()=>{await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');await page.evaluate(()=>document.querySelector('#projectOverviewDialog')?.close());};
 await page.goto(base);await ready();await page.locator('#treeReadingBtn').click();
 const reading=page.locator('.treeReading');await reading.locator('[data-reading-generate]').click();
 await reading.locator('[data-reading-section=problem] .treeReadingProse').waitFor();
 const selectReading=async()=>{
  await reading.locator('[data-reading-section=problem] .treeReadingProse').evaluate(element=>{const range=document.createRange();range.selectNodeContents(element.querySelector('p'));const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);element.dispatchEvent(new Event('pointerup',{bubbles:true}));});
  await page.locator('.selectionAskButton').click();
  const card=reading.locator('.readingAnnotation').last();await card.locator('[data-annotation-models] input').first().waitFor();return card;
 };
 const waitRequest=async count=>{for(let i=0;pending.length<count&&i<200;i++)await new Promise(r=>setTimeout(r,20));assert.equal(pending.length,count);};
 const card=await selectReading();
 assert.equal(await page.locator('.selectionDiscussion[open]').count(),0,'reading uses inline annotations');
 assert.equal(await reading.locator('[data-reading-discussions]').count(),0);
 await card.locator('[data-annotation-question]').fill('解释第一条');await card.getByRole('button',{name:'发送讨论',exact:true}).click();await waitRequest(1);
 assert.ok(pending[0].request.messages.some(m=>String(m.content).includes('章节 application：')),'annotation sees the surrounding article, including non-adjacent sections');
 assert.ok(pending[0].request.messages.some(m=>String(m.content).includes('UNIQUE_SLOT_EVIDENCE')),'cited local evidence reaches the actual model request');
 assert.equal(pending[0].request.messages.reduce((n,m)=>n+(String(m.content).match(/UNIQUE_SLOT_EVIDENCE/g)||[]).length,0),1,'the context must not be duplicated in two user messages');
 assert.ok(pending[0].request.messages.some(m=>{try{return /缺题不能插补/.test(JSON.parse(m.content).content);}catch{return false;}}),'the provider receives original text found beyond the preview');
 await card.getByRole('button',{name:'折叠批注',exact:true}).click();
 pending[0].resolve('第一条后台回答：用不可分割的操作占用。');
 await card.locator('[data-annotation-status]').filter({hasText:'已保存'}).waitFor();
 assert.equal(await card.locator('[data-annotation-content]').isVisible(),false,'a reply does not reopen a collapsed card');
 await card.getByRole('button',{name:'展开批注',exact:true}).click();
 await card.locator('[data-discussion-answer]').filter({hasText:'第一条后台回答'}).waitFor();
 await card.locator('[data-annotation-question]').fill('继续解释第一条');await card.getByRole('button',{name:'发送讨论',exact:true}).click();await waitRequest(2);
 assert.ok(pending[1].request.messages.some(message=>String(message.content).includes('第一条后台回答')),'follow-up includes this thread');
 pending[1].resolve('继续回答：依靠唯一约束。');await card.locator('[data-annotation-status]').filter({hasText:'已保存'}).waitFor();
 const second=await selectReading();await second.locator('[data-annotation-question]').fill('独立第二条');await second.getByRole('button',{name:'发送讨论',exact:true}).click();await waitRequest(3);
 assert.ok(!pending[2].request.messages.some(message=>String(message.content).includes('第一条后台回答')),'a different annotation has independent history');
 await second.getByRole('button',{name:'删除批注',exact:true}).click();pending[2].resolve('删除后的回答不能复活');
 await page.waitForFunction(()=>document.querySelectorAll('.readingAnnotation').length===1);
 // Failed persistence retries storage, never model inference.
 await page.route('**/api/model-conversations',route=>route.request().method()==='PUT'?route.fulfill({status:503,body:'save unavailable'}):route.continue());
 await card.locator('[data-annotation-question]').fill('第三条保存测试');await card.getByRole('button',{name:'发送讨论',exact:true}).click();await waitRequest(4);pending[3].resolve('保存失败也能看到回答');
 await card.locator('[data-annotation-retry]').waitFor();await card.locator('[data-discussion-answer]').filter({hasText:'保存失败也能看到回答'}).waitFor();
 await page.unroute('**/api/model-conversations');const beforeRetry=calls.length;await card.locator('[data-annotation-retry]').click();await page.waitForFunction(()=>document.querySelector('[data-annotation-retry]').hidden);assert.equal(calls.length,beforeRetry);
 const evidence=process.env.TASK_TREE_SELECTION_EVIDENCE_DIR;
 if(evidence){await mkdir(evidence,{recursive:true});await page.screenshot({path:path.join(evidence,'desktop.png')});}
 await page.setViewportSize({width:390,height:844});await card.scrollIntoViewIfNeeded();
 assert.equal(await reading.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
 assert.equal(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
 if(evidence)await page.screenshot({path:path.join(evidence,'mobile.png')});
 await page.setViewportSize({width:1440,height:1000});
 await card.getByRole('button',{name:'折叠批注',exact:true}).click();
 await page.waitForResponse(r=>r.url().includes('/api/model-conversations')&&r.request().method()==='PUT');
 const count=calls.length;await page.reload();await ready();await page.locator('#treeReadingBtn').click();
 await reading.locator('.readingAnnotation').waitFor();
 assert.equal(await reading.locator('.readingAnnotation').count(),1,'deletion is persistent and late reply stays deleted');
 assert.equal(await reading.locator('[data-annotation-content]').isVisible(),false,'collapse is persistent');
 await reading.getByRole('button',{name:'展开批注',exact:true}).click();await reading.locator('[data-discussion-answer]').filter({hasText:'第一条后台回答'}).waitFor();assert.equal(calls.length,count);
 // Closing the reading view is independent of its in-flight annotation request.
 const changed=await selectReading();await changed.locator('[data-annotation-question]').fill('简短改写');await changed.locator('[data-annotation-rewrite]').click();await waitRequest(5);
 await reading.getByRole('button',{name:'关闭整页讲解'}).click();pending[4].resolve('每个时段只允许一次预约。');
 await page.locator('#treeReadingBtn').click();await reading.locator('[data-discussion-answer]').filter({hasText:'每个时段只允许一次预约'}).waitFor();
 assert.match(await reading.locator('[data-reading-section=problem] .treeReadingProse').innerText(),/原子占用/,'suggestion never changes prose automatically');
 await reading.getByText('对比并替换所选文字',{exact:true}).click();await reading.getByRole('button',{name:'确认替换',exact:true}).click();
 await reading.locator('[data-reading-section=problem] .treeReadingProse').filter({hasText:'每个时段只允许一次预约'}).waitFor();
 await reading.locator('.readingAnnotation').last().getByRole('button',{name:'删除批注',exact:true}).click();
 // A source update keeps discussions and refuses to attach to unrelated text.
 await reading.locator('[data-reading-section=problem] [data-reading-edit]').click();await reading.getByLabel('正文（Markdown，可写公式）').fill('完全不同的正文。');await reading.getByRole('button',{name:'保存本节'}).click();
 await reading.locator('[data-annotation-missing]').first().waitFor();await reading.locator('[data-discussion-answer]').filter({hasText:'第一条后台回答'}).waitFor();
 assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),source.replace('- Notes: 保存时原子占用时段。','- Notes: 保存时原子占用时段。计分依据见 research/rules.json。'));
 const disk=JSON.parse(await readFile(path.join(root,'model-node-conversations.json'),'utf8'));
 assert.equal(Object.values(disk.nodes).flat().length,4,'one metadata entry and three completed questions');
 assert.ok(Object.values(disk.nodes).flat().every(turn=>turn.selection.threadId&&turn.selection.sectionId));
 // Existing node discussions still use their dialog and remain independent.
 await reading.getByRole('button',{name:'关闭整页讲解'}).click();
 await page.evaluate(()=>{const el=document.createElement('p');el.id='fixtureNodeSelection';el.textContent='保存时原子占用时段。';el.style.cssText='position:fixed;top:100px;left:100px;z-index:99999;background:white';document.body.append(el);TaskTreeSelection.register(el,{capture:({start,end})=>({treeId:'method',nodeId:'ROOT',kind:'node',path:'',field:'Notes',title:'并发预约',baseline:el.textContent,start,end})});const range=document.createRange();range.selectNodeContents(el);const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);el.dispatchEvent(new Event('pointerup',{bubbles:true}));});
 await page.locator('.selectionAskButton').click();await page.locator('.selectionDiscussion:not(.selectionHistoryDialog) [data-selection-models] input').waitFor();
 const discussion=page.locator('.selectionDiscussion:not(.selectionHistoryDialog)');await discussion.locator('[data-selection-question]').fill('节点仍可讨论');await discussion.locator('[data-selection-discuss]').click();await waitRequest(6);
 await discussion.locator('[data-selection-close]').click();pending[5].resolve('节点后台回答');await page.locator('#selectionHistoryBtn').click();await page.locator('.selectionHistoryDialog [data-discussion-answer]').filter({hasText:'节点后台回答'}).waitFor();
 // Deleting one turn in a shared old scope must retain its sibling.
 const scope='method::讲解/old::ROOT',put={method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({nodes:{[scope]:[{id:'delete-one',question:'一',models:{}},{id:'keep-two',question:'二',models:{}}]}})};
 assert.equal((await fetch(base+'/api/model-conversations',put)).ok,true);
 assert.equal((await fetch(base+'/api/model-conversations',{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:scope,turnIds:['delete-one']})})).ok,true);
 const remaining=await (await fetch(base+'/api/model-conversations')).json();assert.deepEqual(remaining.nodes[scope].map(turn=>turn.id),['keep-two']);
 // Historical tool requests are not answers or applicable rewrite suggestions.
 const saved=await (await fetch(base+'/api/model-conversations')).json();
 const [legacyScope,legacyTurns]=Object.entries(saved.nodes).find(([,turns])=>turns.some(t=>t.selection?.field==='讲解正文'));
 const original=legacyTurns.find(t=>t.selection?.field==='讲解正文');
 const legacy={...original,id:'legacy-tool-fixture',createdAt:new Date().toISOString(),question:'旧搜索请求',selection:{...original.selection,action:'rewrite'},models:{fixture:{ok:true,name:'测试模型',answer:'{"tool":"search","query":"不应展示的原始调用"}'}}};
 assert.equal((await fetch(base+'/api/model-conversations',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({nodes:{[legacyScope]:[legacy]}})})).ok,true);
 await page.reload();await ready();await page.locator('#treeReadingBtn').click();
 await reading.locator('[data-discussion-answer]').filter({hasText:'这轮未形成回答，可继续提问。'}).waitFor();
 assert.equal(await reading.locator('[data-discussion-answer]').filter({hasText:'不应展示的原始调用'}).count(),0);
 assert.equal(await reading.locator('.readingAnnotationTurn').filter({hasText:'旧搜索请求'}).locator('details').count(),0,'raw tool JSON is never an applicable rewrite');
 assert.deepEqual(pageErrors,[]);
});

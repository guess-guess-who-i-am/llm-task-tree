import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import http from 'node:http';
import {starterTreeMarkdown} from './tree-registry.js';
import {readRequestText} from './test-request-body.js';

// Resolve playwright from this file, not the caller's cwd: a cwd-relative path
// points somewhere else whenever the suite runs from a different directory.
const PLATWRIGHT = path.resolve(import.meta.dirname, '../../prototype/swimlane-view/node_modules/playwright');

const history=[{role:'user',content:'第一轮问题'}, {role:'assistant',content:'第一轮答案'},
  {role:'user',content:'甲和乙有矛盾，应按实际关系分类'}, {role:'assistant',content:'保留事实，不按同群推断互信'}];
async function fixture(t,{messages=history,run={},environment={}}={}) {
  const root=await mkdtemp(path.join(os.tmpdir(),'dialogue-persistence-'));
  await mkdir(path.join(root,'trees'));
  await writeFile(path.join(root,'task-tree.md'),starterTreeMarkdown({title:'方法树',role:'method'}));
  await writeFile(path.join(root,'trees/people.md'),starterTreeMarkdown({title:'人物树',role:'method'}));
  await writeFile(path.join(root,'facts.txt'),'本次只读核对的业务事实：当前方法树的根节点用于保存整体思路与推进状态。');
  await writeFile(path.join(root,'task-trees.json'),JSON.stringify({schema:'task-tree-registry/v1',activeMethod:'method',trees:[
    {id:'method',title:'方法树',role:'method',path:'task-tree.md'}, {id:'people',title:'人物树',role:'method',path:'trees/people.md'}]}));
  await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({runs:[{
    id:'saved-run',treeId:'method',nodeId:'ROOT',conversationId:'["method","ROOT"]',status:'completed',messages:messages.slice(0,2),output:messages.at(-1).content,createdAt:'2026-10-17T10:00:00Z',...run}],
    conversations:[{id:'["method","ROOT"]',treeId:'method',nodeId:'ROOT',messages}]}));
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,TASK_TREE_PROJECT_ROOT:root,PORT:'0',TASK_TREE_NO_OPEN:'1',...environment},stdio:['ignore','pipe','pipe']});
  let log='';
  const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error(log)),12000);
    child.stdout.on('data',data=>{log+=data;const url=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];if(url){clearTimeout(timer);resolve(url);}});
    child.stderr.on('data',data=>log+=data);child.once('error',reject);});
  t.after(async()=>{const stopped=new Promise(r=>child.once('exit',r));child.kill();await stopped;await rm(root,{recursive:true,force:true});});
  return {root,base};
}

test('actual HTTP history projects accepted candidate links after restart and leaves stored evidence unchanged',async t=>{
  const candidate='/tmp/delivery-candidate',answer=`实测结果：[报告](<${candidate}/reports/result.md>)。下游37/48。`;
  const messages=[{role:'user',content:'比较实验'},{role:'assistant',content:answer,presentation:{process:'核对原响应。',answer}}];
  const {root,base}=await fixture(t,{messages,run:{output:answer,presentation:messages[1].presentation,
    review:{verdict:'pass',reason:'核对完成'},appliedFiles:['reports/result.md'],checkpoint:{workerPath:candidate}}});
  const stored=await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8');
  const {run}=await(await fetch(base+'/api/codex/run/saved-run')).json();
  assert.match(run.presentation.answer,/\[报告\]\(<reports\/result.md>\)/);
  assert.match(run.messages.at(-1).content,/\[报告\]\(<reports\/result.md>\)/);
  assert.equal(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'),stored);
});

test('real HTTP execution publishes process metadata through host acceptance, API and durable history', {timeout:30000},async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'dialogue-presentation-home-'));let calls=0,workerPid;
  const provider=http.createServer(async(req,res)=>{
    const raw=await readRequestText(req);
    const body=JSON.parse(raw),review=body.tools?.some(tool=>tool.function.name==='completion_review_submit');
    if(body.tool_choice==='required'&&body.tools?.some(t=>t.function.name==='task_tree_continue_single')){
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'mode',type:'function',function:{name:'task_tree_continue_single',arguments:JSON.stringify({category:'tiny_mechanical',scope:'读取一个字段并保存一句回答',evidence:['对话夹具只核对既有字段与原样回答'],reason:'只读对话回归，无独立交付分支',nextCheckpoint:'读取当前树并回答'})}}]}}]}));return;
    }
    const message=review?{tool_calls:[{id:'verdict',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify({verdict:'pass',reason:'只读回答已核对',evidence:['已读取任务树'],dependencyScope:{complete:false,files:[]}})}}]}:
      ++calls===1?{content:'正在读取任务树。',tool_calls:[{id:'read',type:'function',function:{name:'read_file',arguments:'{"path":"facts.txt"}'}}]}:{content:'正式回答：已核对当前树。'};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
  });
  await new Promise(r=>provider.listen(0,'127.0.0.1',r));
  t.after(async()=>{await new Promise(r=>provider.close(r));if(workerPid)try{process.kill(workerPid,'SIGTERM');}catch{}await rm(home,{recursive:true,force:true});});
  const {root,base}=await fixture(t,{environment:{CODEX_HOME:home,TASK_TREE_GLOBAL_ENV_FILE:path.join(home,'.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(home,'api.json'),
    MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''}});
  const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:'method',nodeId:'ROOT',prompt:'只读取当前任务树并简述结果',fresh:false,open:false,progress:true})});
  assert.equal(response.status,202);const {id}=await response.json();
  let run;const deadline=Date.now()+15000;
  do {run=(await(await fetch(base+'/api/codex/run/'+id)).json()).run;if(['completed','failed','stopped'].includes(run.status))break;await new Promise(r=>setTimeout(r,30));}while(Date.now()<deadline);
  assert.equal(run.status,'completed',run.error);assert.equal(calls,2,'one tool round plus final answer, no presentation LLM');
  workerPid=run.timing?.workerPid;
  assert.deepEqual(run.presentation,{process:'正在读取任务树。',answer:'正式回答：已核对当前树。'});
  assert.deepEqual(run.messages.at(-1).presentation,run.presentation);
  assert.match(run.messages.at(-1).content,/正式回答：[\s\S]*【实际交付回执】/);
  const saved=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json')));
  assert.deepEqual(saved.conversations.find(c=>c.nodeId==='ROOT'&&c.treeId==='method').messages.at(-1).presentation,run.presentation);
});

test('answers, process and long legacy receipts stay separate across streaming, reload and mobile', {timeout:45000},async t=>{
  const receipt='【实际交付回执】\n'+Array.from({length:165},(_,i)=>`N${i} · CurrentResult：旧状态 → 已验证的新状态`).join('\n');
  const messages=[{role:'user',content:'请完成节点'},
    {role:'assistant',content:'正式回答：已经完成。\n\n'+receipt},
    {role:'user',content:'继续完善'},
    {role:'assistant',content:'最终回答：已完善并测试。\n\n'+receipt,presentation:{process:'读取资料。\n修改文件。\n运行测试。',answer:'最终回答：已完善并测试。'}}];
  const {base}=await fixture(t,{messages,run:{output:'读取资料。\n修改文件。\n运行测试。最终回答：已完善并测试。',presentation:messages.at(-1).presentation}});
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  const open=async()=>{await page.goto(base+'/?tree=method');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
    if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
    await page.locator('#directRunReopenBtn').click();};
  await open();
  const transcript=page.locator('#directRunTranscript');
  assert.equal(await transcript.locator('.directRunReceipt').count(),2);
  assert.equal(await transcript.locator('.directRunProcess').count(),1);
  assert.equal(await transcript.locator('details[open]').count(),0);
  assert.equal(await transcript.locator('.directRunMessage--assistant').count(),2);
  assert.ok(!(await transcript.locator('.directRunMessage--assistant').allTextContents()).join('').includes('CurrentResult'));
  const answerHeight=await transcript.locator('.directRunMessage--assistant').last().evaluate(e=>e.getBoundingClientRect().height);
  assert.ok(answerHeight<150,`answer height ${answerHeight}`);
  const receiptSummary=transcript.locator('.directRunReceipt summary').first();await receiptSummary.focus();await page.keyboard.press('Enter');
  assert.equal(await transcript.locator('.directRunReceipt').first().evaluate(e=>e.open),true);
  await page.evaluate(()=>{const r=directRunStates.get(activeDirectRunId);r.reasoning='独立思考';renderDirectRunDialog();});
  assert.equal(await transcript.locator('.directRunReceipt').first().evaluate(e=>e.open),true,'open state survives full rerender');
  assert.equal(await transcript.locator('.directRunReasoning').evaluate(e=>e.open),false);
  await transcript.locator('.directRunReceipt summary').first().click();
  await transcript.evaluate(e=>e.scrollTop=e.scrollHeight);
  await page.screenshot({path:'artifacts/dialogue-sections-desktop.png'});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await transcript.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  const geometry=await page.locator('#directRunDialog').evaluate(e=>({width:e.clientWidth,scroll:e.scrollWidth,overflow:[...e.querySelectorAll('*')].filter(x=>x.getBoundingClientRect().right>e.getBoundingClientRect().right+1).slice(0,10).map(x=>[x.tagName,x.id,x.className,x.getBoundingClientRect().width])}));
  assert.ok(geometry.scroll<=geometry.width+1,`dialog must not clip content horizontally: ${JSON.stringify(geometry)}`);
  await page.screenshot({path:'artifacts/dialogue-sections-mobile.png'});
  await page.evaluate(()=>{const r=directRunStates.get(activeDirectRunId);r.status='running';r.workerCompleted=false;r.messages=[{role:'user',content:'当前请求'}];r.output='先检查文件。';delete r.presentation;renderDirectRunDialog();});
  assert.equal(await transcript.locator('.directRunMessage--assistant').count(),0);
  const liveProcess=transcript.locator('[data-direct-run-disclosure="live-process"]');await liveProcess.locator('summary').click();
  await page.evaluate(()=>{const r=directRunStates.get(activeDirectRunId);r.output+='准备修改。';renderDirectRunDialog();r.reasoning+='新的推理';r.messages.push({role:'user',content:'即时指导'});renderDirectRunDialog();});
  assert.equal(await liveProcess.evaluate(e=>e.open),true);
  assert.match(await liveProcess.textContent(),/准备修改/);
  await open();
  assert.equal(await transcript.locator('details[open]').count(),0,'fresh load defaults collapsed');
  assert.equal((await(await fetch(base+'/api/codex/runs')).json()).runs[0].messages.at(-1).content,messages.at(-1).content,'rendering never rewrites raw history');
  assert.deepEqual(errors,[]);
});

test('HTTP history returns complete dialogue after actual server startup',async t=>{
  const {base}=await fixture(t);
  const data=await(await fetch(base+'/api/codex/runs')).json();
  assert.deepEqual(data.runs[0].messages,history);
});

test('runtime idle status does not serialize dialogue or branch payloads',async t=>{
 const long='保留完整原文'.repeat(120000);
 const {base}=await fixture(t,{messages:[{role:'user',content:'之前的要求'},{role:'assistant',content:long}],
  run:{output:long,events:[{text:long}],parallel:{id:'saved-parallel',jobs:[{taskId:'a',output:long}]}}});
 const text=await(await fetch(base+'/api/codex/runs?view=status')).text(),data=JSON.parse(text);
 assert.deepEqual(data.runs,[{id:'saved-run',status:'completed'}]);
 assert.ok(Buffer.byteLength(text)<200,'idle polling needs only execution identity and lifecycle');
 const full=await(await fetch(base+'/api/codex/runs')).json();
 assert.equal(full.runs[0].messages[1].content,long,'status projection must preserve the complete conversation');
 t.diagnostic(JSON.stringify({statusBytes:Buffer.byteLength(text),fullBytes:Buffer.byteLength(JSON.stringify(full))}));
});

test('progress polling omits complete historical text while full dialogue remains available',async t=>{
 const long='完整历史仍可回忆。'.repeat(150000),messages=[{role:'user',content:'之前的要求'},{role:'assistant',content:long}];
 const {base}=await fixture(t,{messages,run:{output:'当前结果'}});
 const response=await fetch(base+'/api/codex/run/saved-run?view=progress');
 const text=await response.text(),data=JSON.parse(text);
 assert.equal(data.run.messages,undefined);assert.equal(data.run.messageCount,2);
 assert.ok(text.length<30000,`progress bytes ${text.length}`);
 const again=await fetch(base+'/api/codex/run/saved-run?view=progress',{headers:{'if-none-match':response.headers.get('etag')}});
 assert.equal(again.status,304);
 const started=performance.now(),fullText=await(await fetch(base+'/api/codex/run/saved-run')).text(),full=JSON.parse(fullText);
 assert.equal(full.run.messages[1].content,long);
 t.diagnostic(JSON.stringify({progressBytes:Buffer.byteLength(text),fullBytes:Buffer.byteLength(fullText),fullReadMs:performance.now()-started,historyPreserved:true}));
});

test('node drafts persist on disk, serialize concurrent keys, reject invalid input and preserve latest clear',async t=>{
  const {base,root}=await fixture(t);
  const put=body=>fetch(base+'/api/codex/drafts',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await put({treeId:'method',nodeId:'ROOT',text:'未发送草稿',attachments:[],updatedAt:100})).status,200);
  await Promise.all(Array.from({length:12},(_,i)=>put({treeId:'method',nodeId:'N'+i,text:'草稿'+i,attachments:[],updatedAt:101})));
  const data=await(await fetch(base+'/api/codex/drafts')).json();
  assert.equal(data.drafts.length,13);
  assert.equal(JSON.parse(await readFile(path.join(root,'.task-tree-dialogue-drafts.json'))).drafts.length,13);
  await put({treeId:'method',nodeId:'ROOT',text:'',attachments:[],updatedAt:200});
  await put({treeId:'method',nodeId:'ROOT',text:'过期请求不能复活草稿',attachments:[],updatedAt:150});
  assert.equal((await(await fetch(base+'/api/codex/drafts')).json()).drafts.find(d=>d.nodeId==='ROOT').text,'');
  assert.equal((await put({treeId:'method',text:'missing node'})).status,400);
  assert.equal((await put({treeId:'method',nodeId:'ROOT',text:[],updatedAt:300})).status,400);
  await put({treeId:'method',nodeId:'ROOT',text:'删除会话时一起清理',updatedAt:301});
  assert.equal((await fetch(base+'/api/codex/conversation?treeId=method&nodeId=ROOT',{method:'DELETE'})).status,200);
  assert.equal((await(await fetch(base+'/api/codex/drafts')).json()).drafts.find(d=>d.nodeId==='ROOT').text,'');
});

test('send failures are visible inside the composer and retain text and attachments for retry',{timeout:30000},async t=>{
  const {base}=await fixture(t,{run:{status:'stopped'}});
  const {chromium}=createRequire(import.meta.url)(PLATWRIGHT);
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.goto(base+'/?tree=method');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
  await page.locator('#directRunReopenBtn').click();
  await page.route('**/api/chat/attachments?*',route=>route.fulfill({json:{attachment:{id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',name:'note.txt',kind:'document',url:'/note'}}}));
  await page.locator('#directRunFileInput').setInputFiles({name:'note.txt',mimeType:'text/plain',buffer:Buffer.from('note')});
  await page.locator('.directRunAttachmentDraft').waitFor();
  await page.locator('#directRunMessageInput').fill('继续推进，不要丢失这条消息');
  let requests=0;
  await page.route('**/api/chat/queue',async route=>{
    if(route.request().method()!=='POST'){await route.continue();return;}
    requests++;
    if(requests===1)await route.fulfill({status:409,json:{error:'原候选暂不可用，请重试'}});
    else if(requests===2)await route.abort('connectionreset');
    else await route.fulfill({status:202,json:{queue:{items:[],paused:false}}});
  });
  await page.locator('#directRunSendBtn').click();
  const notice=page.locator('#directRunActionStatus');
  await notice.waitFor({state:'visible',timeout:2000});assert.match(await notice.textContent(),/未发送.*原候选暂不可用/);
  await page.screenshot({path:path.join(os.tmpdir(),'ide-send-failure-composer.png')});
  assert.equal(await page.locator('#directRunMessageInput').inputValue(),'继续推进，不要丢失这条消息');
  assert.equal(await page.locator('.directRunAttachmentDraft').count(),1);
  await page.locator('#directRunSendBtn').click();
  await page.waitForFunction(()=>document.querySelector('#directRunActionStatus').textContent.includes('未发送')&&!document.querySelector('#directRunSendBtn').disabled);
  assert.equal(await page.locator('#directRunMessageInput').inputValue(),'继续推进，不要丢失这条消息');
  await page.locator('#directRunSendBtn').click();
  await page.waitForFunction(()=>document.querySelector('#directRunMessageInput').value==='');
  assert.equal(requests,3);assert.equal(await page.locator('.directRunAttachmentDraft').count(),0);
  assert.equal(await notice.isVisible(),false,'successful queue admission needs no persistent explanatory line');
});

test('sending during a node material save waits and submits once after the save succeeds',{timeout:30000},async t=>{
  const {base}=await fixture(t,{run:{status:'stopped'}});
  const {chromium}=createRequire(import.meta.url)(PLATWRIGHT);
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.goto(base+'/?tree=method');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
  await page.locator('#directRunReopenBtn').click();
  let release,started;const gate=new Promise(resolve=>release=resolve),uploadStarted=new Promise(resolve=>started=resolve);t.after(()=>release());let requests=0;
  await page.route('**/api/chat/attachments?*',async route=>{started();await gate;await route.fulfill({json:{attachment:{id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',name:'note.txt',kind:'document'}}});});
  await page.route('**/api/node/materials?*',route=>route.fulfill({json:{materials:[]}}));
  await page.route('**/api/chat/queue',route=>{if(route.request().method()!=='POST')return route.continue();requests++;return route.fulfill({status:202,json:{queue:{items:[],paused:false}}});});
  await page.locator('#directRunMaterialsBtn').click();
  await page.waitForFunction(()=>!document.querySelector('#nodeMaterialsAdd').disabled);
  await Promise.all([
    uploadStarted,
    page.locator('#nodeMaterialsFileInput').setInputFiles({name:'note.txt',mimeType:'text/plain',buffer:Buffer.from('note')})
  ]);
  await page.locator('#nodeMaterialsClose').click();
  await page.locator('#directRunMessageInput').fill('资料保存后继续');
  await page.locator('#directRunSendBtn').click();
  assert.equal(await page.locator('#directRunSendBtn').textContent(),'等待资料保存…');assert.equal(requests,0);
  release();await page.waitForFunction(()=>document.querySelector('#directRunMessageInput').value==='');assert.equal(requests,1);
});

test('history entry survives Escape, background progress and tree switches', {timeout:30000},async t=>{
  const {base}=await fixture(t);
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  await page.goto(base+'/?tree=method');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
  const entry=page.locator('#directRunReopenBtn');
  await entry.click();await page.keyboard.press('Escape');
  await page.waitForFunction(()=>!document.querySelector('#directRunDialog').open);
  assert.equal(await entry.isVisible(),true,'Escape must restore the history entry');
  await page.evaluate(()=>beginDirectRunProgress({...directRunStates.get('saved-run')},{openDialog:false}));
  assert.equal(await entry.isVisible(),true,'background queue progress must not hide the entry');
  await page.selectOption('#treeSelect','people');
  await page.waitForFunction(()=>new URL(location.href).searchParams.get('tree')==='people');
  await entry.click();
  assert.match(await page.locator('#directRunConversationSelect').textContent(),/方法树/);
  await page.locator('#directRunConversationSelect').selectOption('saved-run');
  await page.waitForFunction(()=>document.querySelector('#directRunTranscript').textContent.includes('甲和乙有矛盾'));
  await page.locator('#directRunDialogClose').click();
  await entry.click();await page.evaluate(()=>document.querySelector('#directRunDialog').close());
  await page.waitForFunction(()=>!document.querySelector('#directRunReopenBtn').hidden);
  const rect=await entry.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=390&&rect.y+rect.height<=844);
});

test('history entry stays usable when history recovery fails', {timeout:30000},async t=>{
  const {base}=await fixture(t);
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.route('**/api/codex/runs',route=>route.fulfill({status:503,json:{error:'fixture unavailable'}}));
  await page.goto(base+'/?tree=method');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
  assert.equal(await page.locator('#directRunReopenBtn').isVisible(),true,'recovery failure must not remove navigation');
  await page.unroute('**/api/codex/runs');
  await page.locator('#directRunReopenBtn').click();
  await page.waitForFunction(()=>document.querySelector('#directRunTranscript').textContent.includes('甲和乙有矛盾'));
});

test('entering, reloading and leaving a subtree preserves the history entry', {timeout:30000},async t=>{
  const {base,root}=await fixture(t);
  const main=await readFile(path.join(root,'task-tree.md'),'utf8');
  await mkdir(path.join(root,'subtrees'));
  await writeFile(path.join(root,'subtrees/history.md'),main.replace('## ROOT -','## ROOT - 子树'));
  await writeFile(path.join(root,'task-tree.md'),main.replace(/(## ROOT[^\n]*\n)/,'$1- Folded: true\n- SubtreeFile: subtrees/history.md\n- SubtreeCount: 1\n'));
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:844});
    await page.goto(base+'/?tree=method');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
    if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
    await page.locator('[data-node-id="ROOT"] [data-action="edit-subtree"]').dispatchEvent('click');
    await page.waitForFunction(()=>new URL(location.href).searchParams.get('subtree')==='subtrees/history.md');
    await page.reload();await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
    if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
    await page.locator('#directRunReopenBtn').click();
    await page.waitForFunction(()=>document.querySelector('#directRunTranscript').textContent.includes('甲和乙有矛盾'));
    await page.keyboard.press('Escape');
    await page.locator('#directRunReopenBtn').waitFor({state:'visible'});
    await page.screenshot({path:`docs/history-entry-20261115/subtree-${width}.png`});
    await page.locator('#workspaceBannerExitBtn').click();
    await page.waitForFunction(()=>!new URL(location.href).searchParams.has('subtree'));
    assert.equal(await page.locator('#directRunReopenBtn').isVisible(),true);
  }
});

test('other-tree history is discoverable, and unsent drafts survive reload plus a fresh browser context', {timeout:45000},async t=>{
  const {base}=await fixture(t);
  const {chromium}=createRequire(import.meta.url)('../../prototype/swimlane-view/node_modules/playwright');
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/?tree=people');await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
  await page.locator('#directRunReopenBtn').waitFor({state:'visible',timeout:3000});
  await page.locator('#directRunReopenBtn').click();
  assert.match(await page.locator('#directRunConversationSelect').textContent(),/方法树/);
  await page.locator('#directRunConversationSelect').selectOption('saved-run');
  await page.waitForFunction(()=>new URL(location.href).searchParams.get('tree')==='method');
  await page.waitForFunction(()=>document.querySelector('#directRunTranscript').textContent.includes('甲和乙有矛盾'));
  await page.locator('#directRunMessageInput').fill('还没发送的分类补充');
  await page.reload();await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
  await page.locator('#directRunReopenBtn').click();
  await page.waitForFunction(()=>document.querySelector('#directRunMessageInput').value==='还没发送的分类补充');
  const context=await browser.newContext(),other=await context.newPage();
  await other.goto(base+'/?tree=method');await other.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  if(await other.locator('#projectOverviewDialog').evaluate(e=>e.open))await other.locator('#projectOverviewClose').click();
  await other.locator('#directRunReopenBtn').click();
  await other.waitForFunction(()=>document.querySelector('#directRunMessageInput').value==='还没发送的分类补充');
  await other.locator('#directRunDeleteBtn').click();
  await other.waitForFunction(()=>document.querySelector('#directRunMessageInput').value==='');
  await other.reload();await other.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
  assert.equal((await(await fetch(base+'/api/codex/runs')).json()).runs.length,0);
  assert.equal((await(await fetch(base+'/api/codex/drafts')).json()).drafts.find(d=>d.nodeId==='ROOT').text,'');
  if(await other.locator('#projectOverviewDialog').evaluate(e=>e.open))await other.locator('#projectOverviewClose').click();
  assert.equal(await other.locator('#directRunReopenBtn').isVisible(),true,'empty history keeps its navigation entry');
  await other.locator('#directRunReopenBtn').click();
  assert.equal(await other.locator('#directRunConversationSelect option').count(),1,'deleted history must not resurrect');
  assert.equal(await other.locator('#directRunSendBtn').isDisabled(),true,'empty history must not invent a conversation');
  assert.deepEqual(errors,[]);
});

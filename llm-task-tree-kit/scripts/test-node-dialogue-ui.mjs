import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,readFile,writeFile,readdir} from 'node:fs/promises';
import {once} from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {findChromium} from '../server/graph-render.js';

// Real browser + real IDE server, isolated text-only fixture and local model stub.
// This verifies dialogue ownership/persistence, not model quality or live API speed.
const root=path.resolve(import.meta.dirname,'..');
const fixture=await mkdtemp(path.join(os.tmpdir(),'node-dialogue-ui-'));
const codexHome=path.join(fixture,'fixture-codex');
await mkdir(codexHome);
await mkdir(path.join(fixture,'trees'));
const main='# LLM Task Graph\n\n## ROOT - 生活目标\n- Problem: 持续获得体验。\n- NextIdea: 继续推进。\n\n## N9 - 身体底盘\n- Problem: 怎样养好身体？\n- NextIdea: 建立稳定习惯。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n## E1 - 底盘\n- Endpoints: ROOT, N9\n';
const other=main.replace('生活目标','另一棵树');
await writeFile(path.join(fixture,'task-tree.md'),main);
await writeFile(path.join(fixture,'trees/other.md'),other);
await writeFile(path.join(fixture,'task-trees.json'),JSON.stringify({schema:'task-tree-registry/v1',activeMethod:'method',trees:[{id:'method',title:'生活',role:'method',path:'task-tree.md',flowEnabled:false},{id:'other',title:'另一树',role:'reference',path:'trees/other.md',flowEnabled:false}]}));
const turns=[{role:'user',content:'第一轮的问题'},{role:'assistant',content:'第一轮完整答案'},{role:'user',content:'第二轮的问题'}];
const runs=[
  {id:'root-old',nodeId:'ROOT',treeId:'method',conversationId:'old-root',prompt:'已归档的问题',messages:[{role:'user',content:'已归档的问题'}],output:'已归档的独立答案',status:'completed',threadId:'',createdAt:'2026-10-01T00:00:00Z'},
  {id:'root-latest',nodeId:'ROOT',treeId:'method',conversationId:'root-thread',prompt:'第二轮的问题',messages:turns,output:'第二轮完整答案',status:'completed',threadId:'',createdAt:'2026-10-02T00:00:00Z'},
  {id:'body-latest',nodeId:'N9',treeId:'method',conversationId:'body-thread',prompt:'身体的问题',messages:[{role:'user',content:'身体的问题'}],output:'身体完整答案',status:'completed',threadId:'',createdAt:'2026-10-03T00:00:00Z'},
  {id:'other-root',nodeId:'ROOT',treeId:'other',conversationId:'other-thread',prompt:'另一树的问题',messages:[{role:'user',content:'另一树的问题'}],output:'另一树独立答案',status:'completed',threadId:'',createdAt:'2026-10-04T00:00:00Z'}
];
await writeFile(path.join(fixture,'.task-tree-direct-state.json'),JSON.stringify({schema:'task-tree-direct-state/v2',runs,conversations:runs.map(run=>({id:run.conversationId,nodeId:run.nodeId,treeId:run.treeId,messages:[...run.messages,{role:'assistant',content:run.output}],threadId:'',activeRunId:''}))}));

let releaseProvider;
let holdProvider=false;
const requests=[];
const provider=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  if(body.messages.some(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('【独立合并检查】'))){
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'review-fixture',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify({verdict:'pass',reason:'夹具对话已交付',evidence:['已核对只读对话']})}}]}}]}));
    return;
  }
  requests.push(body);
  if(holdProvider) await new Promise(resolve=>{releaseProvider=resolve;});
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.write('data: '+JSON.stringify({choices:[{delta:{content:'本地模型完整回复'},finish_reason:null}]})+'\n\n');
  res.end('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
});
await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
let child,browser,url,workerPid;
async function start(){
  child=spawn(process.execPath,[path.join(root,'server.js')],{cwd:root,env:{...process.env,CODEX_HOME:codexHome,PORT:'0',TASK_TREE_PROJECT_ROOT:fixture,TASK_TREE_NO_OPEN:'1',
    TASK_TREE_GLOBAL_ENV_FILE:path.join(fixture,'.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(fixture,'api-connections.json'),
    MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',
    MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'test-fixture-no-secret',MODEL_AGENT_MAIN_MODEL:'test-fixture'},stdio:['ignore','pipe','pipe']});
  url=await new Promise((resolve,reject)=>{
    let stdout='',stderr='';const timer=setTimeout(()=>reject(new Error('IDE startup timeout: '+stderr)),15000);
    child.stderr.on('data',chunk=>stderr+=chunk);
    child.stdout.on('data',chunk=>{stdout+=chunk;const match=stdout.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
  });
}
async function stop(){if(child&&!child.killed){child.kill('SIGTERM');await once(child,'exit');}}
async function getRuns(){return (await(await fetch(url+'/api/codex/runs')).json()).runs;}
async function waitFor(test,message){
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){const result=await test();if(result)return result;await new Promise(resolve=>setTimeout(resolve,25));}
  throw new Error(message);
}
async function execute(treeId,nodeId,prompt){
  const response=await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId,nodeId,prompt,progress:true,fresh:false,open:false})});
  const payload=await response.json();assert.equal(response.status,202,JSON.stringify(payload));return payload;
}
async function finished(id){return waitFor(async()=>{const {run}=await(await fetch(url+'/api/codex/run/'+id)).json();if(!['starting','running'].includes(run.status)){assert.equal(run.status,'completed',run.error);workerPid=run.timing?.workerPid||workerPid;return run;}return null;},'Local fixture turn did not finish');}
try{
  await start();
  assert.equal((await getRuns()).length,3,'duplicate ROOT executions are one node record');
  assert.equal((await fetch(url+'/api/codex/conversation',{method:'DELETE'})).status,400);
  assert.equal((await fetch(url+'/api/codex/conversation?treeId=method&nodeId=MISSING',{method:'DELETE'})).status,404);
  const {chromium}=createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
  const executablePath=findChromium();
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  async function openDialogue(){
    await page.locator('#directRunReopenBtn').waitFor({state:'visible'});
    if(await page.locator('#projectOverviewDialog').evaluate(element=>element.open))await page.locator('#projectOverviewClose').click();
    await page.locator('#directRunReopenBtn').click();
  }
  await page.goto(url,{waitUntil:'domcontentloaded'});
  await openDialogue();
  const select=page.locator('#directRunConversationSelect');
  assert.equal(await select.locator('option').count(),3,'dropdown includes discoverable conversations in other project trees');
  assert.match(await select.textContent(),/生活目标（ROOT）/);
  assert.match(await select.textContent(),/身体底盘（N9）/);
  await select.selectOption('root-latest');
  for(const content of ['第一轮的问题','第一轮完整答案','第二轮的问题','第二轮完整答案'])assert.ok((await page.locator('#directRunTranscript').textContent()).includes(content),content+' retained');
  assert.ok(!(await page.locator('#directRunTranscript').textContent()).includes('已归档的独立答案'));
  await page.locator('#directRunNextBtn').click();assert.equal(await select.inputValue(),'body-latest');
  await page.locator('#directRunPrevBtn').click();assert.equal(await select.inputValue(),'root-latest');
  // Opening an unpositioned fixture lets the normal tree UI persist its layout.
  // Compare deletion with the post-load baseline, not pre-layout fixture bytes.
  await page.evaluate(()=>saveTree());
  const treeBeforeDeletion=await readFile(path.join(fixture,'task-tree.md'),'utf8');
  assert.match(treeBeforeDeletion,/## ROOT - 生活目标/);assert.match(treeBeforeDeletion,/## N9 - 身体底盘/);
  await page.locator('#directRunDeleteBtn').click();
  await waitFor(async()=>await select.locator('option').count()===2,'Deleted node still in UI');
  assert.match(await select.textContent(),/身体底盘（N9）/);
  assert.equal(await readFile(path.join(fixture,'task-tree.md'),'utf8'),treeBeforeDeletion,'Deleting dialogue cannot delete or edit tree');
  assert.equal(await readFile(path.join(fixture,'trees/other.md'),'utf8'),other);
  assert.deepEqual((await getRuns()).map(run=>run.id).sort(),['body-latest','other-root']);
  await page.reload({waitUntil:'domcontentloaded'});
  await openDialogue();
  assert.equal(await select.locator('option').count(),2,'Deleted conversation stays deleted after refresh');
  await stop();await start();
  assert.deepEqual((await getRuns()).map(run=>run.id).sort(),['body-latest','other-root'],'Deleted conversation stays deleted after server restart');
  await page.goto(url,{waitUntil:'domcontentloaded'});
  await openDialogue();
  assert.equal(await select.locator('option').count(),2);

  // Same node is resumed through the real server and shared-worker/provider path.
  const first=await finished((await execute('method','ROOT','新的第一轮')).id);
  assert.ok(first.threadId.startsWith('deepseek-'));
  holdProvider=true;
  const second=await execute('method','ROOT','继续第二轮');
  await waitFor(()=>releaseProvider,'Held provider request did not arrive');
  assert.equal((await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:'method',nodeId:'ROOT',prompt:'不能并发覆盖',progress:true})})).status,409);
  assert.equal((await fetch(url+'/api/codex/conversation?treeId=method&nodeId=ROOT',{method:'DELETE'})).status,409,'Executing node cannot be deleted');
  holdProvider=false;releaseProvider();releaseProvider=null;
  const resumed=await finished(second.id);
  assert.equal(resumed.threadId,first.threadId,'Node reuses its model thread');
  const request=requests.at(-1).messages.filter(message=>['user','assistant'].includes(message.role) && !message.tool_calls);
  const firstAssistant=first.messages.findLast(m=>m.role==='assistant');
  assert.match(firstAssistant.content,/本地模型完整回复/);assert.match(firstAssistant.content,/【实际交付回执】/);
  assert.deepEqual(request,[{role:'user',content:'新的第一轮'},firstAssistant,{role:'user',content:'继续第二轮'}],'Full textual history, including the host receipt, reaches the provider');
  const latest=await getRuns();assert.equal(latest.filter(run=>run.nodeId==='ROOT'&&run.treeId==='method').length,1);
  assert.equal(latest.find(run=>run.treeId==='other').id,'other-root','Same ROOT ID in other tree remains isolated');
  await page.reload({waitUntil:'domcontentloaded'});
  await openDialogue();
  assert.equal(await select.locator('option').count(),3,'Two turns cannot create duplicate node entries');
  await select.selectOption(second.id);
  assert.ok((await page.locator('#directRunTranscript').textContent()).includes('新的第一轮'));
  await page.locator('#directRunDeleteBtn').click();
  await waitFor(async()=>await select.locator('option').count()===2,'Resumed dialogue was not deleted');
  await assert.rejects(readFile(path.join(codexHome,'task-tree-dialogues',first.threadId+'.json')),error=>error.code==='ENOENT');
  assert.ok((await readdir(path.join(codexHome,'task-tree-dialogues/deleted'))).some(name=>name.startsWith(first.threadId)),'Deleted global text is recoverably archived');
  await stop();await start();
  assert.deepEqual((await getRuns()).map(run=>run.id).sort(),['body-latest','other-root']);
  assert.equal(await readFile(path.join(fixture,'task-tree.md'),'utf8'),treeBeforeDeletion);
  const backups=await readdir(path.join(fixture,'.task-tree-dialogue-backups'));
  assert.ok(backups.some(name=>name.endsWith('-node-index.json')),'Original duplicate records backed up');
  assert.ok(backups.some(name=>name.endsWith('-deleted.json')),'Deleted dialogue recoverably backed up');
  console.log(JSON.stringify({ok:true,fixture,realBrowser:true,oneConversationPerNode:true,fullMultiTurnHistory:true,nodeNameAndId:true,nodeNavigation:true,deleteOnlyDialogue:true,refreshAndRestartPersistence:true,crossTreeIsolation:true,realProviderThreadReuse:true,busyReturns409:true,missingReturns404:true,invalidReturns400:true,recoverableArchive:true}));
}finally{
  if(releaseProvider)releaseProvider();
  await browser?.close();await stop();
  if(workerPid)try{process.kill(workerPid,'SIGTERM');}catch{}
  await new Promise(resolve=>provider.close(resolve));
}

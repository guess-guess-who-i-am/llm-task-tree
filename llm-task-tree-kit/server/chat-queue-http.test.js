import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {findChromium} from './graph-render.js';
import {readRequestText} from './test-request-body.js';

test('real node composer queues, edits, deletes and executes in FIFO; reload retains unsent messages', {timeout:60000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'chat-queue-http-'));const codexHome=path.join(root,'codex');await mkdir(codexHome);
 let child,provider,browser,release,releaseSecond;const requests=[],errors=[];let held=true;
 t.after(async()=>{
  release?.();releaseSecond?.();await browser?.close();
  if(child&&child.exitCode===null&&child.signalCode===null)await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),5000);child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');});
  if(provider)await new Promise(resolve=>{provider.close(resolve);provider.closeAllConnections();});
  await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
 });
 const tree='# LLM Task Graph\n## ROOT - 测试顺序消息\n- Problem: 按先后顺序回答问题\n- NextIdea: 仅回答当前问题，不实施工程\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';await writeFile(path.join(root,'task-tree.md'),tree);
 const hold=new Promise(r=>release=r),holdSecond=new Promise(r=>releaseSecond=r);
 provider=http.createServer(async(req,res)=>{
  const raw=await readRequestText(req);
  try{
   const body=JSON.parse(raw);const users=body.messages.filter(m=>m.role==='user');requests.push({prompt:users.at(-1)?.content,at:Date.now()});
   if(held){held=false;await hold;}else if(requests.length===2)await holdSecond;
   const name='task_tree_answer_only_submit';assert.ok(body.tools.some(t=>t.function.name===name));
   const message={content:null,tool_calls:[{id:'answer-'+requests.length,type:'function',function:{name,arguments:JSON.stringify({reason:'用户要求简短回答',answer:'已按顺序回答 '+requests.length})}}]};
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message}]}));
  }catch(error){errors.push(error.message);res.writeHead(500);res.end('{}');}
 });await new Promise(r=>provider.listen(0,'127.0.0.1',r));
 const source=path.resolve(import.meta.dirname,'..');const launch=async()=>{child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,
  CODEX_HOME:codexHome,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),
  MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},stdio:['ignore','pipe','pipe']});
 return await new Promise((resolve,reject)=>{let logs='',stderr='';const timer=setTimeout(()=>reject(Error('startup '+stderr)),15000);child.stderr.on('data',c=>stderr+=c);child.stdout.on('data',c=>{logs+=c;const m=logs.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('exit',c=>{clearTimeout(timer);reject(Error('server exited '+c+' '+stderr));});});};let base=await launch();
 const target={kind:'node',treeId:'method',nodeId:'ROOT'};
 const send=async(method,body)=>{const r=await fetch(base+'/api/chat/queue',{method,headers:{'content-type':'application/json'},body:JSON.stringify({target,...body})});const v=await r.json();assert.ok(r.ok,JSON.stringify(v));return v.queue;};
 const {chromium}=createRequire(new URL('../../package.json',import.meta.url))('./prototype/swimlane-view/node_modules/playwright');
 browser=await chromium.launch({headless:true,executablePath:findChromium()});const page=await browser.newPage({viewport:{width:1280,height:900}});page.on('pageerror',e=>errors.push('browser: '+e.message));
 await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
 await page.evaluate(()=>runDirectNode('ROOT'));
 await page.waitForFunction(()=>document.querySelector('#directRunDialog').open);
 let failedQueueRead=false;
 await page.route('**/api/chat/queue?*',async route=>{
  if(!failedQueueRead&&route.request().method()==='GET'){
   failedQueueRead=true;await route.abort('connectionreset');return;
  }
  await route.continue();
 });
 // The composer may already have a poll in flight; a refresh during that load
 // is a no-op by design, so wait for one that does reach the network.
 const routeDeadline=Date.now()+5000;while(!failedQueueRead&&Date.now()<routeDeadline){await page.evaluate(()=>window.chatQueue.refresh(document.querySelector('#directRunQueue')));await new Promise(r=>setTimeout(r,25));}
 assert.equal(failedQueueRead,true,'the queue poll must encounter a transient disconnect');
 await page.evaluate(()=>window.chatQueue.refresh(document.querySelector('#directRunQueue')));
 await page.waitForFunction(()=>document.querySelector('#directRunQueue .chatQueueError')===null,null,{timeout:3000});
 assert.equal(await page.locator('#directRunQueue .chatQueueError').count(),0,'a recovered poll must not leave a stale transport error');
 await page.unroute('**/api/chat/queue?*');
 const firstDeadline=Date.now()+15000;while(!requests.length&&Date.now()<firstDeadline)await new Promise(r=>setTimeout(r,25));
 assert.equal(requests.length,1,'first model request must be observed before queue assertions');
 // First run is held. Two more messages are queued via the actual composer.
 // Lose the POST acknowledgement after the server saved it; a user retry must
 // keep the original client ID and cannot purchase another execution.
 const enqueueIds=[];let loseAck=true;
 await page.route('**/api/chat/queue',async route=>{
  if(route.request().method()!=='POST'){await route.continue();return;}
  enqueueIds.push(route.request().postDataJSON().clientMessageId);
  const response=await route.fetch();if(loseAck){loseAck=false;await route.abort('failed');}else await route.fulfill({response});
 });
 await page.locator('#directRunMessageInput').fill('第二条仅回答 QUEUE_SECOND');await page.locator('#directRunSendBtn').click();
 await page.waitForFunction(()=>document.querySelector('#directRunDialog').textContent.includes('未发送：'));
 assert.equal(await page.locator('#directRunMessageInput').inputValue(),'第二条仅回答 QUEUE_SECOND');
 await page.locator('#directRunSendBtn').click();
 await page.locator('#directRunQueue .chatQueuePreview').getByText('第二条仅回答 QUEUE_SECOND',{exact:true}).waitFor();
 assert.equal(enqueueIds.length,2);assert.equal(enqueueIds[0],enqueueIds[1]);
 await page.locator('#directRunMessageInput').fill('第三条将删除 QUEUE_DELETE');await page.locator('#directRunSendBtn').click();
 await page.locator('#directRunMessageInput').fill('保留原草稿');
 await page.locator('#directRunQueue').getByRole('button',{name:'展开消息队列',exact:true}).click();
 const second=page.locator('#directRunQueue article').filter({hasText:'QUEUE_SECOND'});
 await second.getByRole('button',{name:'编辑',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('#directRunMessageInput').value==='第二条仅回答 QUEUE_SECOND');
 await page.locator('#directRunMessageInput').fill('第二条修改为 QUEUE_REVISED');
 await page.getByRole('button',{name:'保存修改',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('#directRunMessageInput').value==='保留原草稿');
 await page.locator('#directRunQueue').getByRole('button',{name:'展开消息队列',exact:true}).click();
 await page.locator('#directRunQueue article').filter({hasText:'QUEUE_REVISED'}).waitFor();
 await page.locator('#directRunQueue article').filter({hasText:'QUEUE_DELETE'}).getByRole('button',{name:'删除',exact:true}).click();
 await page.waitForFunction(()=>!document.querySelector('#directRunQueue').textContent.includes('QUEUE_DELETE'));
 assert.equal(requests.length,1,'queued messages must not reach the active model');
 await page.reload();await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');await page.locator('#directRunReopenBtn').click();
 await page.locator('#directRunQueue .chatQueuePreview').getByText('第二条修改为 QUEUE_REVISED',{exact:true}).waitFor();
 await page.screenshot({path:path.resolve(source,'../docs/queue-dispatch-fix-20261115/node-queue.png')});
 const queue=await(await fetch(base+'/api/chat/queue?'+new URLSearchParams({target:JSON.stringify(target)}))).json();assert.equal(queue.queue.items.length,1);
 release();
 const deadline=Date.now()+20000;
 while(Date.now()<deadline&&requests.length<2)await new Promise(r=>setTimeout(r,50));
 assert.equal(requests.length,2,JSON.stringify(errors));assert.match(JSON.stringify(requests[1]),/QUEUE_REVISED/);assert.doesNotMatch(JSON.stringify(requests),/QUEUE_DELETE/);
 await page.waitForFunction(()=>document.querySelector('#directRunQueue').hidden);
 assert.equal(await page.locator('#directRunQueue article[data-queue-state=running]').count(),0,'executing messages belong only in the conversation');
 await page.locator('#directRunMessageInput').fill('只回答第三条 QUEUE_FOLLOWUP');
 await page.locator('#directRunSendBtn').click();
 await page.locator('#directRunQueue .chatQueuePreview').getByText('只回答第三条 QUEUE_FOLLOWUP',{exact:true}).waitFor();
 await page.locator('#directRunQueue').getByRole('button',{name:'展开消息队列',exact:true}).click();
 assert.equal(await page.locator('#directRunQueue article').count(),1,'only the pending message remains in the queue');
 assert.equal(await page.locator('#directRunQueue article[data-queue-state=running]').count(),0);
 assert.equal(requests.length,2,'a new message must wait for the executing request');
 releaseSecond();
 await page.waitForFunction(()=>document.querySelector('#directRunTranscript').textContent.includes('已按顺序回答 3'));
 assert.equal(requests.length,3);assert.match(JSON.stringify(requests[2]),/QUEUE_FOLLOWUP/);
 assert.deepEqual(errors,[]);
 const saved=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));assert.ok(saved.runs.some(r=>r.queueMessageId));
 // API validates the destination and prevents direct forging of claimed IDs.
 const forged=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,treeId:'method',nodeId:'ROOT',prompt:'forged',queueMessageId:'fake'})});assert.equal(forged.status,409);
 // A paused conversation can send a chosen existing instruction from the UI.
 await send('POST',{clientMessageId:'keep',content:'保留待编辑'});
 await send('PATCH',{action:'edit',id:'keep',revision:1});
 await send('POST',{clientMessageId:'chosen',content:'暂停后立即发送 QUEUE_NOW'});
 await send('PATCH',{action:'pause'});
 await page.evaluate(()=>window.chatQueue.refresh(document.querySelector('#directRunQueue')));
 const queuePanel=page.locator('#directRunQueue');
 if(await queuePanel.getByRole('button',{name:'展开消息队列',exact:true}).count())await queuePanel.getByRole('button',{name:'展开消息队列',exact:true}).click();
 await queuePanel.locator('article').filter({hasText:'QUEUE_NOW'}).getByRole('button',{name:'立即发送',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('#directRunTranscript').textContent.includes('已按顺序回答 4'));
 assert.equal(requests.length,4);assert.match(JSON.stringify(requests[3]),/QUEUE_NOW/);
 const afterNow=await(await fetch(base+'/api/chat/queue?'+new URLSearchParams({target:JSON.stringify(target)}))).json();
 assert.equal(afterNow.queue.items.find(item=>item.id==='keep').status,'editing');
 await send('DELETE',{id:'keep'});
 await send('POST',{clientMessageId:'next',content:'下一条',intent:'execute'});await send('PATCH',{action:'pause'});
 await page.evaluate(()=>window.chatQueue.refresh(document.querySelector('#directRunQueue')));
 await page.locator('#directRunQueue').getByRole('button',{name:'继续队列',exact:true}).waitFor({state:'visible'});
 await page.screenshot({path:path.resolve(source,'../docs/queue-dispatch-fix-20261115/paused-queue.png')});
 // Editing holds dispatch without revoking authorization. An idle code reload
 // must preserve that authorization rather than turn it into a durable pause.
 await send('PATCH',{action:'edit',id:'next',revision:1});
 const resumed=await send('POST',{clientMessageId:'after-stop',content:'暂停后发送的新任务'});
 assert.equal(resumed.paused,false,'a new explicit send must resume the persisted FIFO');
 assert.deepEqual(resumed.items.filter(item=>item.status!=='running').map(item=>item.id),['next','after-stop']);
 const idleDeadline=Date.now()+5000;let reload;
 do{reload=await fetch(base+'/api/runtime/reload',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});if(reload.status===409)await new Promise(r=>setTimeout(r,25));}while(reload.status===409&&Date.now()<idleDeadline);
 assert.equal(reload.status,202,await reload.text());
 if(child.exitCode===null&&child.signalCode===null)await new Promise(resolve=>child.once('exit',resolve));
 const durable=JSON.parse(await readFile(path.join(root,'.task-tree-chat-queue.json'),'utf8')).groups[0];
 assert.equal(durable.paused,false,'idle runtime replacement must not silently suspend authorized pending messages');
 assert.equal(durable.items.find(item=>item.id==='next').status,'editing');
 base=await launch();await page.goto(base);await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
 await send('PATCH',{action:'cancel-edit',id:'next',revision:2});
 const restartedDeadline=Date.now()+15000;while(requests.length<6&&Date.now()<restartedDeadline)await new Promise(r=>setTimeout(r,25));
 assert.equal(requests.length,6,'unsent messages must automatically drain after a real runtime restart');
 assert.match(JSON.stringify(requests[4]),/下一条/);assert.match(JSON.stringify(requests[5]),/暂停后发送的新任务/);
 assert.deepEqual(errors,[]);
});

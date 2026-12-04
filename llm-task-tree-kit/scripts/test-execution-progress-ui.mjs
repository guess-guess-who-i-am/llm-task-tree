import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {copyFile, mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {findChromium} from '../server/graph-render.js';
import {parseTreeNodeFields} from '../server/tree-quality.js';

// Local SSE fixture + real IDE/shared worker/tools/hooks + real browser.
// No business tree or real model credentials are read or modified.
const root=path.resolve(import.meta.dirname,'..');
const fixture=await mkdtemp(path.join(os.tmpdir(),'execution-progress-ui-'));
// Production stores dialogue outside the project. Keep the mock CODEX_HOME
// outside too, so Stop does not mistake saving a chat for editing project code.
const codexHome=await mkdtemp(path.join(os.tmpdir(),'execution-progress-codex-'));
await mkdir(path.join(fixture,'.codex/hooks'),{recursive:true});
await mkdir(path.join(fixture,'llm-task-tree'),{recursive:true});
await writeFile(path.join(fixture,'llm-task-tree/setup-task-tree.kitpath'),root);
for(const file of ['hooks.json','hooks/turn-start.mjs','hooks/stop-postflight.mjs']){
  await copyFile(path.join(root,'.codex',file),path.join(fixture,'.codex',file));
}
const notes='已有收入分支事实，不能为通过容量检查而截断或删除。'.repeat(310);
const main=`# LLM Task Graph

## ROOT - 生活目标
- Problem: 保持身体健康，同时能持续推进收入和体验。
- NextIdea: 推进选中的身体节点。

## N9 - 身体底盘
- Problem: 如何改善睡眠和时间安排？
- NextIdea: 改进已有孩子，不重新命名。

## N9_1 - 睡眠基线
- Problem: 如何安排睡眠？
- Approach: 记录作息。
- NextIdea: 记录今天的睡眠。

## N9_2 - 时间安排
- Problem: 如何保留休息时间？
- NextIdea: 安排每天休息时段。

## N10 - 收入分支
- Problem: 如何持续产生收入？
- Notes: ${notes}
- NextIdea: 保持现有事实并推进收入。

# GraphState
- Current: ROOT
- Next: N9

# Edges
## E_ROOT_BODY - 身体
- Endpoints: ROOT, N9
## E_ROOT_INCOME - 收入
- Endpoints: ROOT, N10
## E_BODY_SLEEP - 睡眠
- Endpoints: N9, N9_1
## E_BODY_TIME - 时间
- Endpoints: N9, N9_2
`;
assert.ok(Buffer.byteLength(main)>12*1024,'exercise a genuinely oversized existing main tree');
await writeFile(path.join(fixture,'task-tree.md'),main);
const subtree=`# LLM Task Graph Subtree

> Fold root: N9

## N9 - 身体底盘
- CurrentResult: 睡眠和时间节点已有可以执行的行动。

## N9_1 - 睡眠基线
- Problem: 如何安排睡眠？
- Approach: 固定起床时间，保留足够睡眠。
- Metrics: 连续三天有完整作息记录。
- NextIdea: 今天开始记录实际起床和入睡时间。

## N9_2 - 时间安排
- Problem: 如何保留休息时间？
- Approach: 每天保留休息时段，减少过载。
- NextIdea: 为明天安排一个明确的休息时段。

# GraphState
- Current: N9
- Next: N9_1

# Edges
## E_BODY_SLEEP - 睡眠
- Endpoints: N9, N9_1
## E_BODY_TIME - 时间
- Endpoints: N9, N9_2
`;
let child,browser,url,workerPid,releaseRequest;
let mode='expand',round=0;
const requests=[],providerErrors=[];
const held=()=>new Promise(resolve=>{releaseRequest=resolve;});
function sse(res,delta,finishReason='stop'){
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.write('data: '+JSON.stringify({choices:[{delta,finish_reason:finishReason}]})+'\n\n');
  res.end('data: [DONE]\n\n');
}
function tool(name,args,id){return {index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}};}
const provider=http.createServer(async(req,res)=>{
  try{
    let raw='';for await(const chunk of req)raw+=chunk;
    const request=JSON.parse(raw);requests.push(request);round++;
    if(mode==='fail'||mode==='recover'){
      if(round===1)await held();
      if(mode==='recover'&&round===2){
        await held();sse(res,{content:'本轮已完成：网关恢复了，同一个节点继续对话，未重跑写树工具。'});return;
      }
      res.writeHead(mode==='recover'?524:502,{'content-type':'application/json','retry-after':mode==='recover'?'3':'1','cf-ray':'isolated-test-ray'});res.end(JSON.stringify({error:{message:'隔离测试网关暂时不可用'}}));return;
    }
    if(round===1){
      await held();
      sse(res,{content:'我先读取当前树和身体节点，再保留原有节点编号进行展开。',tool_calls:[tool('task_tree_read',{},'read-main')]},'tool_calls');return;
    }
    if(round===2){
      const result=JSON.parse(request.messages.findLast(message=>message.role==='tool').content);
      assert.equal(result.ok,true);assert.match(result.markdown,/N9_1/);assert.match(result.markdown,/N10/);
      sse(res,{content:'原有睡眠和时间节点已确认，将原编号一起移入子树。',tool_calls:[tool('task_tree_subtree',{action:'write',path:'subtrees/N9-subtree.md',foldRoot:'N9',markdown:subtree,reason:'改善身体分支并保留已有节点'},'fold-body')]},'tool_calls');return;
    }
    if(round===3){
      const result=JSON.parse(request.messages.findLast(message=>message.role==='tool').content);
      assert.equal(result.ok,true,JSON.stringify(result));
      await held();
      sse(res,{content:'本轮已结束：身体底盘已保存为子树，原睡眠和时间节点编号不变，收入分支保持不变。'});return;
    }
    throw new Error('Unexpected extra model round: '+round);
  }catch(error){providerErrors.push(error.message);res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:error.message}}));}
});
await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
const backupProvider=http.createServer(provider.listeners('request')[0]);
await new Promise(resolve=>backupProvider.listen(0,'127.0.0.1',resolve));
async function waitFor(test,message){
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){const result=await test();if(result)return result;await new Promise(resolve=>setTimeout(resolve,40));}
  throw new Error(message);
}
async function getRun(id){return (await(await fetch(url+'/api/codex/run/'+id)).json()).run;}
async function start(){
  child=spawn(process.execPath,[path.join(root,'server.js')],{cwd:root,env:{...process.env,CODEX_HOME:codexHome,PORT:'0',TASK_TREE_PROJECT_ROOT:fixture,TASK_TREE_NO_OPEN:'1',TASK_TREE_QUALITY_MODE:'advisory',MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:`http://127.0.0.1:${backupProvider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'test-fixture-no-secret',MODEL_AGENT_MAIN_MODEL:'test-fixture'},stdio:['ignore','pipe','pipe']});
  url=await new Promise((resolve,reject)=>{
    let output='',errors='';const timer=setTimeout(()=>reject(new Error('startup timeout '+errors)),15000);
    child.stderr.on('data',chunk=>errors+=chunk);
    child.stdout.on('data',chunk=>{output+=chunk;const match=output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
    child.once('error',reject);
  });
}
try{
  await start();
  const {chromium}=createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
  const executablePath=findChromium();
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  await page.goto(url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>typeof runDirectNode==='function' && nodes.some(node=>node.id==='N9'));
  if(await page.locator('#projectOverviewDialog').evaluate(element=>element.open))await page.locator('#projectOverviewClose').click();
  await page.evaluate(()=>runDirectNode('N9'));
  const first=await waitFor(async()=>{const list=(await(await fetch(url+'/api/codex/runs')).json()).runs;return list.find(run=>run.nodeId==='N9');},'first run missing');
  await waitFor(()=>releaseRequest,'provider did not receive first request');
  const busy=await getRun(first.id);
  assert.ok(busy.progress,'running response must expose stage, elapsed time and ETA');
  assert.ok(busy.progress.label);assert.ok(Number.isFinite(busy.progress.elapsedMs));
  assert.equal(busy.progress.estimatedRemainingMs,null,'no fake ETA without samples');
  await page.locator('#directRunProgress').waitFor({state:'visible'});
  await waitFor(async()=>/已用时.*暂无法可靠预估/.test(await page.locator('#directRunProgress').textContent()),'unknown ETA and elapsed not visible');
  assert.equal(await page.locator('.directRunToolLog').getAttribute('open'),null,'technical tools should not dominate the conversation');
  const system=requests[0].messages.filter(message=>message.role==='system').map(message=>message.content).join('\n');
  assert.match(system,/中文/);assert.match(system,/中间|过程|进度/);assert.match(system,/最终|结束|完成/,'Chinese policy must cover final answer as well as progress');
  releaseRequest();releaseRequest=null;
  await waitFor(async()=>{
    const run=await getRun(first.id);
    workerPid=run.timing?.workerPid||workerPid;
    if(run.status==='failed')throw new Error(`Execution stopped before readback: ${run.error}; rounds=${round}; provider=${providerErrors.join(';')}`);
    return round===3&&releaseRequest;
  },'subtree write did not reach final model round');
  const after=await readFile(path.join(fixture,'task-tree.md'),'utf8');
  const mainNodes=parseTreeNodeFields(after);
  assert.deepEqual(mainNodes.map(node=>node.id).sort(),['N10','N9','ROOT']);
  assert.equal(mainNodes.find(node=>node.id==='N10').fields.Notes,notes,'sibling facts preserved completely');
  assert.match(after,/- Current: ROOT/);assert.match(after,/- Next: N9/);
  assert.ok(Buffer.byteLength(after)>12*1024,'advisory mode must allow a remaining oversized sibling without truncation');
  assert.equal(mainNodes.find(node=>node.id==='N9').fields.SubtreeFile,'subtrees/N9-subtree.md');
  const branch=await readFile(path.join(fixture,'subtrees/N9-subtree.md'),'utf8');
  assert.deepEqual(parseTreeNodeFields(branch).map(node=>node.id).sort(),['N9','N9_1','N9_2'],'stable child IDs moved instead of renamed');
  assert.match(branch,/固定起床时间/);assert.match(branch,/一个明确的休息时段/);
  const beforeFinish=await getRun(first.id);
  assert.ok(beforeFinish.events.some(event=>event.type==='tool/completed' && event.toolName==='task_tree_subtree' && event.result.ok));
  releaseRequest();releaseRequest=null;
  const done=await waitFor(async()=>{const run=await getRun(first.id);return !['starting','running'].includes(run.status)&&run;},'run did not finish');
  workerPid=done.timing?.workerPid;assert.equal(done.status,'completed',done.error);
  assert.equal(round,3,'successful large-tree mutation must not trigger gate-repair model turns');
  await waitFor(async()=>/本轮已结束.*执行完成/.test(await page.locator('#directRunDialogStatus').textContent()),'completion not visible');
  assert.match(await page.locator('#directRunProgress').textContent(),/本轮用时/);
  assert.doesNotMatch(await page.locator('#directRunProgress').textContent(),/预计还需|仍在执行/);
  assert.match(await page.locator('#directRunTranscript').textContent(),/身体底盘已保存为子树/);
  const postflight=JSON.parse(await readFile(path.join(fixture,'.task-tree-maintenance/latest/status.json'),'utf8'));
  assert.ok(postflight.warnings?.length,'oversize quality issue remains observable as advisory');

  // History-derived ETA must survive an IDE restart, not only a process-local cache.
  child.kill('SIGTERM');await once(child,'exit');
  await start();
  await page.goto(url,{waitUntil:'domcontentloaded'});
  if(await page.locator('#projectOverviewDialog').evaluate(element=>element.open))await page.locator('#projectOverviewClose').click();
  await page.locator('#directRunReopenBtn').waitFor({state:'visible'});
  await page.locator('#directRunReopenBtn').click();
  assert.match(await page.locator('#directRunTranscript').textContent(),/身体底盘已保存为子树/,'completed dialogue persists across restart');

  mode='fail';round=0;
  await page.locator('#directRunMessageInput').fill('继续推进，检查失败时是否明确结束。');
  await page.locator('#directRunSendBtn').click();
  await waitFor(()=>releaseRequest,'second request missing');
  const second=await waitFor(async()=>{const runs=(await(await fetch(url+'/api/codex/runs')).json()).runs;return runs.find(run=>run.nodeId==='N9'&&run.id!==first.id);},'resumed run missing');
  const secondBusy=await getRun(second.id);
  assert.ok(secondBusy.progress.sampleCount>=1,'successful node history should provide ETA evidence');
  assert.ok(Number.isFinite(secondBusy.progress.estimatedRemainingMs));
  await waitFor(async()=>/历史执行|历史参考/.test(await page.locator('#directRunProgress').textContent()),'historical ETA basis not visible');
  releaseRequest();releaseRequest=null;
  await waitFor(async()=>/自动恢复/.test(await page.locator('#directRunProgress').textContent()),'recovering phase not visible');
  const failed=await waitFor(async()=>{const run=await getRun(second.id);return run.status==='failed'&&run;},'502 did not end execution');
  assert.match(failed.error,/502/);
  assert.equal(round,3,'persistent failure has only two additional requests');
  assert.deepEqual(failed.timing.rounds[0].attempts.map(a=>a.status),[502,502,502]);
  await waitFor(async()=>/本轮已结束.*执行失败/.test(await page.locator('#directRunDialogStatus').textContent()),'failed terminal state not visible');
  assert.match(await page.locator('#directRunError').textContent(),/502/);
  assert.match(await page.locator('#directRunError').textContent(),/已自动重试 2 次/);
  assert.doesNotMatch(await page.locator('#directRunTranscript').textContent(),/正在执行，等待下一段输出|正在准备执行/);
  assert.equal(await page.locator('#directRunConversationSelect option').count(),1,'continuation is the same node dialogue');

  const beforeRecovery=await readFile(path.join(fixture,'task-tree.md'),'utf8');
  mode='recover';round=0;
  await page.locator('#directRunMessageInput').fill('验证网关瞬时故障自动恢复，不修改树。');
  await page.locator('#directRunSendBtn').click();
  await waitFor(()=>releaseRequest,'recovery request missing');
  const third=await waitFor(async()=>{const runs=(await(await fetch(url+'/api/codex/runs')).json()).runs;return runs.find(run=>run.id!==first.id&&run.id!==second.id);},'recovery run missing');
  releaseRequest();releaseRequest=null;
  await waitFor(async()=>/自动恢复/.test(await page.locator('#directRunProgress').textContent()),'transient recovery not visible');
  assert.match(await page.locator('#directRunProgress').textContent(),/秒后再次请求/);
  await waitFor(()=>releaseRequest,'retry did not reach provider');
  releaseRequest();releaseRequest=null;
  const recovered=await waitFor(async()=>{const run=await getRun(third.id);if(run.status==='failed')throw new Error(`recovery failed: ${run.error}`);return run.status==='completed'&&run;},'retry did not finish');
  assert.equal(round,2);
  assert.deepEqual(recovered.timing.rounds[0].attempts.map(a=>a.status),[524,200]);
  assert.equal(recovered.timing.rounds[0].attempts[1].endpoint,`http://127.0.0.1:${backupProvider.address().port}`);
  assert.equal(recovered.timing.rounds[0].attempts[0].retryDelayMs,3000);
  assert.equal(recovered.timing.rounds[0].attempts[0].responseHeaders['cf-ray'],'isolated-test-ray');
  assert.equal(await readFile(path.join(fixture,'task-tree.md'),'utf8'),beforeRecovery,'recovery cannot replay prior writes');
  assert.ok(recovered.timing.tools.every(t=>!['task_tree_write','task_tree_subtree'].includes(t.toolName)));
  await waitFor(async()=>/网关恢复了/.test(await page.locator('#directRunTranscript').textContent()),'recovered output not visible');
  assert.deepEqual(providerErrors,[]);
  console.log(JSON.stringify({ok:true,fixture,realBrowser:true,realToolsAndHooks:true,oversizedTreeAdvisory:true,stableChildIds:true,siblingsPreserved:true,realSubtreeReadback:true,chinesePrompt:true,unknownEta:true,historicalEta:true,restartTimingPersistence:true,visibleElapsed:true,visibleCompleted:true,visible502Failure:true,visibleRecovery:true,transient524Recovered:true,longRetryAfterHonored:true,retriesNeverReplayWrites:true,noGateRepairRounds:true,modelRounds:3,toolCalls:done.timing?.tools?.length,endToEndMs:done.timing?.totalMs}));
}finally{
  if(releaseRequest)releaseRequest();
  await browser?.close();
  if(child && child.exitCode===null){child.kill('SIGTERM');await once(child,'exit');}
  if(workerPid)try{process.kill(workerPid,'SIGTERM');}catch{}
  provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));
  backupProvider.closeAllConnections();await new Promise(resolve=>backupProvider.close(resolve));
}

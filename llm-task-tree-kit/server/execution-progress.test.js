import test from 'node:test';
import assert from 'node:assert/strict';
import { executionProgress, recordRunDuration, readableExecutionError, recordCompactionProgress,
  recordIntegrationProgress, recordParallelExecutionPhase, recordWorkerIntegrationPhase, endWorkerIntegrationPhase } from './execution-progress.js';

test('review Hook failure ends the active Hook stage instead of showing an ongoing wait',()=>{
 const run={status:'running',phase:'checking'};
 recordIntegrationProgress(run,{method:'hook/started',params:{event:'Stop'}});
 recordIntegrationProgress(run,{method:'hook/failed',params:{event:'Stop',causeCode:'HOOK_COMMAND_FAILED'}});
 assert.match(run.reviewActivity.message,/失败/);assert.ok(run.reviewActivity.activityEndedAt);
 assert.equal(run.reviewActivity.stage,'hook-result');
});

test('a resumed worker clears old merge activity and counts only intervals owned by the current process',()=>{
  const start=Date.parse('2026-11-18T03:40:00Z');
  const old={name:'merging',label:'正在解决 58 个合并冲突',startedAt:'2026-11-18T00:56:07.930Z',
    durationsMs:{integrating:300}};
  const job={status:'preparing',workerCompleted:false,integrationPhase:old};
  endWorkerIntegrationPhase(job,start);
  assert.equal(job.integrationPhase.name,undefined);assert.equal(job.integrationPhase.label,undefined);
  assert.deepEqual(job.integrationPhase.durationsMs,{integrating:300});
  recordWorkerIntegrationPhase(job,'merging','本次冲突',start+5);
  endWorkerIntegrationPhase(job,start+35);
  endWorkerIntegrationPhase(job,start+80);
  recordWorkerIntegrationPhase(job,'integrating','重试整合',start+100);
  assert.deepEqual(job.integrationPhase.durationsMs,{integrating:300,merging:30});
  assert.equal(Date.parse(job.integrationPhase.startedAt),start+100);
});

test('review activity shows live stream and no-tool continuations instead of a generic acceptance label',()=>{
  const run={status:'running',phase:'checking',createdAt:new Date().toISOString()};
  recordIntegrationProgress(run,{method:'runtime/loading'});
  recordIntegrationProgress(run,{method:'model/request-started',params:{round:1}});
  recordIntegrationProgress(run,{method:'model/stream-progress',params:{textChars:0,reasoningChars:120,toolArgumentChars:80,toolCalls:1}});
  assert.match(executionProgress(run).label,/正在生成/);
  assert.equal(run.reviewActivity.stream.reasoningChars,120);
  recordIntegrationProgress(run,{method:'model/round-completed',params:{round:1,toolCalls:1,totalMs:20000}});
  recordIntegrationProgress(run,{method:'model/continuing',params:{reason:'final-format',message:'正在修正最终回执'}});
  assert.equal(run.reviewActivity.roundsWithoutTools,1);
  assert.match(executionProgress(run).label,/修正最终回执.*1 轮未执行取证工具/);
  recordIntegrationProgress(run,{method:'tool/started',params:{toolName:'read_file'}});
  assert.equal(run.reviewActivity.roundsWithoutTools,0);
  assert.equal(run.reviewActivity.stage,'tool');
  recordIntegrationProgress(run,{method:'review/submitted',params:{verdict:'failed'}});
  assert.match(executionProgress(run).label,/判定已收到/);
  assert.equal(run.status,'running','submission alone is not final delivery');
});

test('a blocked prerequisite has a frozen clock and a pending-condition label, never execution failure',()=>{
  const run={status:'blocked',createdAt:'2026-11-13T00:00:00Z',updatedAt:'2026-11-13T00:00:10Z'};
  const first=executionProgress(run,[],Date.parse('2026-11-13T01:00:00Z'));
  const later=executionProgress(run,[],Date.parse('2026-11-13T02:00:00Z'));
  assert.equal(first.phase,'blocked');assert.match(first.label,/待补充条件或协调/);assert.doesNotMatch(first.label,/失败/);
  assert.equal(first.elapsedMs,10000);assert.equal(later.elapsedMs,first.elapsedMs);assert.equal(first.estimatedRemainingMs,0);
});

test('delegation preparation and its failure are not presented as running parallel workers',()=>{
  const run={status:'running',phase:'model',executionMode:'single',parallel:{jobs:[]}};
  recordParallelExecutionPhase(run,{status:'preparing',phase:'checkpoint',message:'保存已有成果后拆分剩余工作'});
  assert.equal(run.phase,'delegating');assert.equal(run.executionMode,'single');
  assert.match(executionProgress(run).label,/子任务尚未启动/);
  recordParallelExecutionPhase(run,{status:'failed',event:'delegation_preparation_failed',message:'存储失败，成果保留'});
  assert.equal(run.phase,'delegation-failed');assert.equal(run.status,'running');
  assert.match(executionProgress(run).label,/分工准备失败/);
  recordParallelExecutionPhase(run,{id:'actual',status:'running',jobs:[{taskId:'a'},{taskId:'b'}]});
  assert.equal(run.executionMode,'parallel');assert.equal(run.phase,'parallel');
});

test('parallel handback displays execution repair through worker notifications until fresh review',()=>{
  const run={status:'running',phase:'checking',output:'原成果',reviewActivity:{message:'验收调用 read_file'},parallel:{coordination:{phase:'repairing'}}};
  recordParallelExecutionPhase(run,{status:'checking',event:'review_repair_started',detail:{taskIds:['a','b']}});
  assert.equal(run.phase,'repairing');assert.match(run.reviewActivity.message,/退回.*执行阶段/);
  recordParallelExecutionPhase(run,{event:'review_repair_progress',detail:{taskId:'a',notification:{method:'tool/started',params:{toolName:'exec_commands'}}}});
  assert.equal(run.phase,'repairing');assert.match(run.reviewActivity.message,/执行阶段修复.*exec_commands/);
  recordParallelExecutionPhase(run,{notification:{method:'model/request-started'},taskId:'a'});
  assert.equal(run.phase,'repairing');
  recordParallelExecutionPhase(run,{event:'final_review_phase',detail:{phase:'checking',message:'执行阶段修复已保存，重新只读验收。'}});
  assert.equal(run.phase,'checking');assert.match(run.reviewActivity.message,/重新只读验收/);
  recordParallelExecutionPhase(run,{status:'checking',event:'final_review_progress',detail:{notification:{method:'tool/started'}}});
  assert.equal(run.phase,'checking');assert.equal(run.output,'原成果');assert.equal(run.status,'running');
});

test('direct handback notifications describe execution repair rather than reviewer tool calls',()=>{
  const run={status:'running',phase:'repairing',output:'保留答案'};
  recordIntegrationProgress(run,{method:'tool/started',params:{toolName:'exec_commands'}});
  assert.match(run.reviewActivity.message,/执行阶段修复.*exec_commands/);
  assert.doesNotMatch(run.reviewActivity.message,/验收调用/);
  assert.equal(run.output,'保留答案');assert.equal(run.phase,'repairing');
});

test('review continuation exposes receipt repair and retains round diagnostics, not private model content',()=>{
  const run={status:'running',phase:'checking',output:'执行者产物'};
  recordIntegrationProgress(run,{method:'model/continuing',params:{reason:'final-format',detail:'工具参数错误：arguments 缺少 dependencyScope',message:'正在修正最终回执，不重做任务'}});
  assert.match(run.reviewActivity.message,/修正最终回执/);
  assert.equal(run.reviewActivity.continuation.detail,'工具参数错误：arguments 缺少 dependencyScope');
  recordIntegrationProgress(run,{method:'model/round-completed',params:{round:3,totalMs:60000,toolCalls:1,outputChars:0,finishReason:'tool_calls',privateText:'not retained'}});
  assert.deepEqual(run.reviewActivity.lastModelRound,{round:3,totalMs:60000,toolCalls:1,outputChars:0,finishReason:'tool_calls'});
  assert.ok(!JSON.stringify(run).includes('not retained'));
  assert.equal(run.status,'running');assert.equal(run.output,'执行者产物');
});

test('review progress preserves worker answer and running status until final acceptance',()=>{
  const run={status:'running',phase:'checking',output:'本轮全部完成',streams:{agentMessage:{text:'原输出'}},createdAt:new Date().toISOString()};
  const before=JSON.stringify(run.streams);
  const activity=recordIntegrationProgress(run,{method:'tool/started',params:{toolName:'read_file'}});
  assert.equal(activity,'验收调用 read_file');assert.equal(run.status,'running');
  assert.equal(run.output,'本轮全部完成');assert.equal(JSON.stringify(run.streams),before);
  assert.equal(executionProgress(run).label,'验收调用 read_file');
  recordIntegrationProgress(run,{method:'item/updated',params:{item:{type:'agentMessage',delta:'私有验收输出'}}});
  assert.match(run.reviewActivity.message,/正在接收验收输出/);
  assert.equal(run.reviewActivity.receivedChars,'私有验收输出'.length);
  assert.ok(!JSON.stringify(run.reviewActivity).includes('私有验收输出'));
  run.status='failed';assert.match(executionProgress(run).label,/本轮已结束.*失败/);
});

test('review progress distinguishes reasoning, Hook completion and durable saving without claiming acceptance',()=>{
  const run={status:'running',phase:'checking'};
  recordIntegrationProgress(run,{method:'model/request-started'});
  assert.equal(run.reviewActivity.round,1);
  recordIntegrationProgress(run,{method:'item/updated',params:{item:{type:'reasoning',delta:'private thought'}}});
  assert.match(run.reviewActivity.message,/验收模型正在分析/);
  recordIntegrationProgress(run,{method:'hook/completed',params:{event:'Stop'}});
  assert.match(run.reviewActivity.message,/收尾 Hook 已返回/);
  recordIntegrationProgress(run,{method:'execution/saving'});
  assert.match(run.reviewActivity.message,/保存验收结果/);
  assert.equal(run.status,'running');
  assert.ok(!JSON.stringify(run.reviewActivity).includes('private thought'));
});

test('summary HTTP failure retains its actual stage in the public Chinese error', () => {
  const message = readableExecutionError('上下文摘要失败，当前输入需要压缩才能继续；原文与已保存结果保留。原因：模型 HTTP 502（deepseek-v4.1-flash）（已重试 2 次）: private html');
  assert.match(message,/上下文摘要失败/);
  assert.match(message,/HTTP 502/);
  assert.doesNotMatch(message,/private html/);
});

test('compaction deferred/completed clears retry phase without claiming task completion', () => {
  for (const method of ['context/compaction-deferred','context/compaction-completed','context/compaction-failed','context/compaction-capacity-warning']) {
    const run={status:'running',phase:'retrying',retryAt:Date.now()+5000};
    recordCompactionProgress(run,method);
    assert.equal(run.phase,'model'); assert.equal(run.status,'running');
    assert.equal(Object.hasOwn(run,'retryAt'),false);
  }
  const run={status:'running',phase:'model'};
  recordCompactionProgress(run,'context/compaction-started');
  assert.equal(run.phase,'summarizing');
  recordCompactionProgress(run,'other'); assert.equal(run.phase,'summarizing');
});

test('legacy turn timeout is neutral and explains that sending can continue', () => {
  const message = readableExecutionError('DeepSeek 请求超时');
  assert.match(message, /累计.*上限/);
  assert.match(message, /发送.*继续/);
  assert.doesNotMatch(message, /DeepSeek 请求超时/);
});

test('summarizing is an explicit running phase, not a terminal state', () => {
  const progress = executionProgress({ status: 'running', phase: 'summarizing', createdAt: new Date().toISOString() });
  assert.equal(progress.phase, 'summarizing');
  assert.match(progress.label, /整理长上下文/);
});

test('parallel progress exposes failed and blocked branches instead of counting only merged work',()=>{
  const progress=executionProgress({status:'running',phase:'parallel',createdAt:new Date().toISOString(),parallel:{jobs:[
    {status:'completed'},{status:'completed'},{status:'failed'},{status:'blocked'},{status:'running'}
  ]}});
  assert.match(progress.label,/2\/5 完成，1 失败，1 阻塞，1 进行中/);
});

test('all delivery-waiting branches are shown as waiting while task wall time remains explicit',()=>{
  const now=Date.now();
  const progress=executionProgress({status:'running',phase:'parallel',createdAt:new Date(now-60000).toISOString(),parallel:{jobs:[
    {status:'running',deliveryActivity:{status:'waiting'}},
    {status:'running',deliveryActivity:{status:'waiting'}}
  ]}},[],now);
  assert.match(progress.label,/等待用户补充或交付条件变化/);
  assert.match(progress.label,/0 进行中，2 等待/);
  assert.equal(progress.waitingBranches,2);
  assert.equal(progress.elapsedMs,60000,'elapsed remains total wall-clock time, not active model time');
});

test('all delivery-waiting branches are shown as waiting while task wall time remains explicit',()=>{
  const now=Date.now();
  const progress=executionProgress({status:'running',phase:'parallel',createdAt:new Date(now-60000).toISOString(),parallel:{jobs:[
    {status:'running',deliveryActivity:{status:'waiting'}},
    {status:'running',deliveryActivity:{status:'waiting'}}
  ]}},[],now);
  assert.match(progress.label,/等待用户补充或交付条件变化/);
  assert.match(progress.label,/0 进行中，2 等待/);
  assert.equal(progress.waitingBranches,2);
  assert.equal(progress.elapsedMs,60000,'elapsed remains total wall-clock time, not active model time');
});

test('handed-off coordinators never enter the business delivery denominator',()=>{
  const progress=executionProgress({status:'running',phase:'parallel',createdAt:new Date().toISOString(),parallel:{jobs:[
    {taskId:'parent',status:'delegated',splitChildren:['a','b']},{taskId:'a',status:'completed'},{taskId:'b',status:'running'}
  ]}});
  assert.match(progress.label,/1\/2 完成/);assert.match(progress.label,/1 已交棒/);
});

test('integration, independent check and repair remain visible running phases', () => {
  const run = { status: 'running', createdAt: new Date().toISOString() };
  for (const [phase, label] of [['merging', '整合'], ['checking', '独立检查'], ['repairing', '修复']]) {
    const progress = executionProgress({ ...run, phase });
    assert.equal(progress.phase, phase);
    assert.match(progress.label, new RegExp(label));
  }
});

test('stopped is terminal, freezes elapsed time and never becomes a successful ETA sample', () => {
  const run = { treeId: 'a', nodeId: 'N1', status: 'stopped', createdAt: new Date(1000).toISOString(), updatedAt: new Date(2500).toISOString() };
  const progress = executionProgress(run, [], 9000);
  assert.equal(progress.elapsedMs, 1500); assert.equal(progress.estimatedRemainingMs, 0); assert.match(progress.label, /已停止/);
  const samples = []; recordRunDuration(samples, run); assert.deepEqual(samples, []);
  assert.match(executionProgress({ ...run, status: 'stopping' }).label, /正在停止/);
});

test('no invented ETA, terminal state and elapsed time are explicit', () => {
  const run={treeId:'a',nodeId:'N9',status:'running',createdAt:new Date(1000).toISOString(),updatedAt:new Date(2000).toISOString(),phase:'model'};
  assert.equal(executionProgress(run,[],5000).estimatedRemainingMs,null);
  assert.equal(executionProgress(run,[],5000).elapsedMs,4000);
  const completed={...run,status:'failed',updatedAt:new Date(3500).toISOString()};
  assert.equal(executionProgress(completed,[],9000).elapsedMs,2500);
  assert.equal(executionProgress(completed,[],9000).label,'本轮已结束，执行失败');
});

test('only same node measured successes inform transparent historical ETA', () => {
  const run={treeId:'a',nodeId:'N9',status:'running',createdAt:new Date(1000).toISOString()};
  const samples=[{treeId:'a',nodeId:'N9',totalMs:10000},{treeId:'a',nodeId:'N9',totalMs:20000},{treeId:'b',nodeId:'N9',totalMs:999999}];
  const progress=executionProgress(run,samples,6000);
  assert.equal(progress.sampleCount,2);
  assert.equal(progress.estimatedRemainingMs,10000);
  assert.deepEqual(progress.estimateRangeMs,[5000,15000]);
  assert.match(progress.estimateBasis,/历史.*2/);
  assert.equal(executionProgress(run,samples,30000).estimatedRemainingMs,null);
  assert.equal(executionProgress(run,samples,30000).overEstimate,true);
});

test('duration records carry no dialogue or tools and never use failures as ETA samples', () => {
  const samples=[];
  recordRunDuration(samples,{id:'r',treeId:'a',nodeId:'N',status:'completed',createdAt:new Date(1000).toISOString(),updatedAt:new Date(2234).toISOString(),timing:{totalMs:100},output:'PRIVATE'});
  recordRunDuration(samples,{id:'f',treeId:'a',nodeId:'N',status:'failed',timing:{totalMs:100}});
  assert.equal(samples.length,1);
  assert.equal(samples[0].totalMs,1234);
  assert.deepEqual(Object.keys(samples[0]),['runId','treeId','nodeId','totalMs']);
});

test('invalid or nonpositive wall time never creates a misleading model-only sample', () => {
  const samples=[];
  for(const updatedAt of [undefined,'invalid',new Date(1000).toISOString(),new Date(500).toISOString()])
    recordRunDuration(samples,{id:String(updatedAt),status:'completed',createdAt:new Date(1000).toISOString(),updatedAt,timing:{totalMs:500}});
  assert.deepEqual(samples,[]);
});

test('completed duration includes independent review and merge, not just the shorter model turn', () => {
  const samples=[];
  recordRunDuration(samples,{id:'whole',treeId:'a',nodeId:'N',status:'completed',
    createdAt:new Date(1000).toISOString(),updatedAt:new Date(11000).toISOString(),timing:{totalMs:1000}});
  assert.equal(samples[0].totalMs,10000);
});

test('same run duration is refreshed from terminal timestamps without duplicate samples', () => {
  const samples=[{runId:'same',treeId:'a',nodeId:'N',totalMs:1000}];
  const run={id:'same',treeId:'a',nodeId:'N',status:'completed',createdAt:new Date(1000).toISOString(),updatedAt:new Date(11000).toISOString()};
  recordRunDuration(samples,run);recordRunDuration(samples,run);
  assert.deepEqual(samples,[{runId:'same',treeId:'a',nodeId:'N',totalMs:10000}]);
});

test('gateway HTML errors become a clear Chinese failure, not raw markup', () => {
  assert.equal(readableExecutionError('DeepSeek HTTP 502: <!DOCTYPE html> private dump'),'模型网关返回 HTTP 502，本轮执行已失败；不是仍在执行。请稍后重试，已有成功保存的修改不会自动回滚。');
  assert.equal(readableExecutionError('模型 HTTP 502（glm-5.3）（已重试 2 次）: private dump'),'模型网关返回 HTTP 502（已自动重试 2 次，仍失败），本轮执行已失败；不是仍在执行。请稍后重试，已有成功保存的修改不会自动回滚。');
});

test('a context HTTP400 explains the actual capacity failure, not a generic gateway outage',()=>{
  const raw='模型 HTTP 400（deepseek-v4.1-flash）: '+JSON.stringify({error:{message:JSON.stringify({msg:'prompt is too long: 1743408 tokens \\u003e 1048576 maximum'})}});
  const message=readableExecutionError(raw);
  assert.match(message,/上下文/);assert.match(message,/1743408/);assert.match(message,/1048576/);
  assert.doesNotMatch(message,/请稍后重试/);
});

test('empty git diff errors explain the recoverable failure', () => {
  assert.match(readableExecutionError('git diff 失败:'), /Git 差异读取失败/);
  assert.match(readableExecutionError('git diff 失败:'), /Git 仓库/);
});

test('recovery is a running phase; exhausted retries are explicit and terminal', () => {
  const run={status:'running',phase:'retrying',createdAt:new Date().toISOString()};
  assert.match(executionProgress(run).label,/自动恢复/);
  assert.equal(executionProgress(run).phase,'retrying');
  const now=Date.now();
  assert.match(executionProgress({...run,retryAt:now+120000},[],now).label,/120 秒后再次请求/);
  assert.match(executionProgress({...run,retryAt:now+120000},[],now+30000).label,/90 秒后再次请求/);
  assert.match(readableExecutionError('DeepSeek HTTP 502（已重试 2 次）: <html>'),/已自动重试 2 次，仍失败/);
});

test('live branch evidence overrides stale delegation checkpoint activity',()=>{
  const run={status:'running',phase:'delegating',delegationActivity:{status:'preparing'},parallel:{id:'started',status:'running',jobs:[{taskId:'a',status:'running'},{taskId:'b',status:'queued'}]}};
  const progress=executionProgress(run);
  assert.equal(progress.phase,'parallel');assert.match(progress.label,/正在执行拆分任务/);
  assert.doesNotMatch(progress.label,/尚未启动/);
  run.phase='checking';assert.match(executionProgress(run).label,/最终验收/,'review phase remains authoritative');
  run.updatedAt='2000-01-01T00:00:00Z';
  recordParallelExecutionPhase(run,{taskId:'a',notification:{method:'tool/completed'}});
  assert.ok(Date.parse(run.updatedAt)>Date.parse('2000-01-01T00:00:00Z'),'child activity refreshes the parent last-activity timestamp');
});



test('delegation preparation shows the actual merge and startup message rather than a stale checkpoint',()=>{
  const run={status:'running',createdAt:new Date().toISOString()};
  recordParallelExecutionPhase(run,{event:'delegation_preparing',status:'preparing',phase:'merging',message:'正在解决3个合并冲突'});
  assert.equal(run.executionMode,'single');
  assert.match(executionProgress(run).label,/正在解决3个合并冲突/);
  recordParallelExecutionPhase(run,{event:'delegation_preparing',status:'preparing',phase:'delegation-start',message:'已有成果已保存，正在创建并行工作区'});
  assert.match(executionProgress(run).label,/正在创建并行工作区/);
  recordParallelExecutionPhase(run,{id:'started',status:'running'});
  assert.equal(run.delegationActivity,undefined);
});

test('review tool elapsed is distinct from the whole task and freezes on receipt',()=>{
 const run={status:'running',phase:'checking',createdAt:new Date(Date.now()-86*60000).toISOString()};
 recordIntegrationProgress(run,{method:'tool/started',params:{toolName:'completion_review_verify',toolCallId:'a'}});
 const start=Date.parse(run.reviewActivity.activityStartedAt);
 const first=executionProgress(run,[],start+3000);assert.equal(first.activityElapsedMs,3000);assert.equal(first.activityRunning,true);assert.ok(first.elapsedMs>85*60000);
 recordIntegrationProgress(run,{method:'tool/completed',params:{toolName:'completion_review_verify',result:{ok:true}}});
 const ended=Date.parse(run.reviewActivity.activityEndedAt);assert.equal(executionProgress(run,[],ended+90000).activityElapsedMs,ended-start);assert.equal(executionProgress(run,[],ended+90000).activityRunning,false);
});

test('verification copy progress identifies host preparation without adding a model round',()=>{
 const run={status:'running',phase:'checking'};
 recordIntegrationProgress(run,{method:'model/request-started',params:{}});
 const round=run.reviewActivity.round;
 const started=recordIntegrationProgress(run,{method:'review/verification-preparation',params:{status:'started',toolCallId:'a',workspaceKind:'test-copy'}});
 assert.match(started,/准备.*副本/);assert.match(started,/尚未启动/);
 assert.equal(run.reviewActivity.stage,'verification-preparation');
 assert.equal(run.reviewActivity.round,round);
 const done=recordIntegrationProgress(run,{method:'review/verification-preparation',params:{status:'completed',toolCallId:'a',workspaceKind:'test-copy',durationMs:3200}});
 assert.match(done,/准备完成/);assert.equal(run.reviewActivity.stage,'tool');
 assert.equal(run.reviewActivity.round,round);
});

test('a returned Stop hook no longer accumulates hook execution time',()=>{
 const run={status:'running',phase:'checking'};
 recordIntegrationProgress(run,{method:'hook/started',params:{event:'Stop'}});
 recordIntegrationProgress(run,{method:'hook/completed',params:{event:'Stop'}});
 const end=Date.parse(run.reviewActivity.activityEndedAt);
 assert.ok(Number.isFinite(end));assert.equal(executionProgress(run,[],end+60000).activityRunning,false);
});

test('parallel progress distinguishes model transport, local tools, preparation and integration',()=>{
 const run={status:'running',phase:'parallel',parallel:{jobs:[
  {status:'preparing'},{status:'preparing',workerCompleted:true,integrationPhase:{name:'merging'}},
  {status:'running',activeTools:{one:'exec_command'}},{status:'running',activeModelRequests:2},
  {status:'running',capacityActivity:{status:'waiting'}},{status:'completed',activeModelRequests:3},
  {status:'queued'}
 ]}};
 const result=executionProgress(run);
 assert.deepEqual(result.branchActivity,{requests:2,modelBranches:1,preparing:1,integrating:1,tools:1,executing:1,retrying:0,waitingForUpstream:0});
 assert.match(result.label,/模型请求 2/);
 assert.match(result.label,/整合 1/);
});

test('parallel progress distinguishes upstream wait from free or occupied API slots',()=>{
 const run={status:'running',phase:'parallel',parallel:{jobs:[
   {taskId:'a',status:'running',activeModelRequests:1,workerCompleted:true},
   {taskId:'b',status:'queued',dependsOn:['a']},
   {taskId:'c',status:'queued',dependsOn:['b']},
   {taskId:'d',status:'queued',dependsOn:[]},
   {taskId:'e',status:'blocked',failure:{code:'DEPENDENCY_BLOCKED'}},
   {taskId:'f',status:'blocked',failure:{code:'MERGE_CONFLICT_BLOCKED'}},
   {taskId:'g',status:'queued',dependsOn:['a'],splitChildren:['b','c']}
 ]}};
 const result=executionProgress(run);
 assert.equal(result.branchActivity.requests,1);
 assert.equal(result.branchActivity.waitingForUpstream,3);
 assert.match(result.label,/等上游 3/);
});

test('submitted review shows the specific host dependency wait and its completion',()=>{
 const run={status:'running',phase:'checking'};
 recordIntegrationProgress(run,{method:'review/submitted',params:{verdict:'pass'}});
 recordIntegrationProgress(run,{method:'review/stage',params:{operation:'review.dependencies.inspect',status:'started'}});
 assert.match(executionProgress(run).label,/核对.*输入/);
 assert.equal(run.reviewActivity.stage,'host');assert.ok(!run.reviewActivity.activityEndedAt);
 recordIntegrationProgress(run,{method:'review/stage',params:{operation:'review.dependencies.inspect',status:'failed',durationMs:20}});
 assert.match(executionProgress(run).label,/中断/);assert.ok(run.reviewActivity.activityEndedAt);
});

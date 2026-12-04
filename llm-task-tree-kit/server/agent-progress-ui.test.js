import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('review typing and completion notice preserve the measured no-tool round label',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const typing=source.slice(source.indexOf('function directRunTypingLabel('),source.indexOf('\nfunction directRunNodeKey('));
  const notice=source.slice(source.indexOf('function directRunCompletionNotice('),source.indexOf('\nfunction directRunAcceptanceResult('));
  const context=vm.createContext({});vm.runInContext(typing+notice,context);
  const label='正在修正最终回执（连续 4 轮未执行取证工具）';
  const run={status:'running',workerCompleted:true,progress:{phase:'checking',label},reviewActivity:{message:'正在修正最终回执'}};
  assert.equal(context.directRunTypingLabel(run),label);
  assert.match(context.directRunCompletionNotice(run),/连续 4 轮未执行取证工具/);
});

test('branch cards expose strategy, compaction and communication without leaking HTML',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunParallelHtml('),source.indexOf('\nfunction directRunCompletionNotice('));
  const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const context=vm.createContext({escapeHtml:escape,attr:escape});
  vm.runInContext(fn,context);
  const html=context.directRunParallelHtml({parallel:{id:'run',supervision:{status:'observing',checks:2,lastSummary:'<发现遗漏交付>'},coordination:{message:'<定点恢复>，其它分支继续'},jobs:[{taskId:'a',status:'running',title:'分支A',
    communication:{label:'已收到 2 条回复'},executionStrategy:{reason:'<接口待确认>'},contextActivity:{message:'本分支压缩完成'},
    deliveryActivity:{status:'action-required',message:'<交付条件错误>，不是API慢'}}]}});
  assert.match(html,/已收到 2 条回复/);assert.match(html,/本分支压缩完成/);
  assert.match(html,/执行方式：&lt;接口待确认&gt;/);assert.ok(!html.includes('<接口待确认>'));
  assert.match(html,/查看进展 \/ 对话/);
  assert.match(html,/协调器：&lt;定点恢复&gt;，其它分支继续/);
  assert.match(html,/执行协调 Agent/);assert.match(html,/已观察 2 次/);assert.match(html,/&lt;发现遗漏交付&gt;/);assert.ok(!html.includes('<发现遗漏交付>'));
  assert.match(html,/交付阻塞：&lt;交付条件错误&gt;，不是API慢/);
  assert.equal(context.directRunParallelHtml({}), '');
});

test('waiting delivery appears once, is not labeled executing, and shows wait duration',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunParallelHtml('),source.indexOf('\nfunction directRunCompletionNotice('));
  const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const context=vm.createContext({escapeHtml:escape,attr:escape,Date,directRunDurationLabel:ms=>`${Math.floor(ms/60000)} 分`});
  vm.runInContext(fn,context);
  const message='等待用户补充或交付条件变化：缺少目标文件';
  const html=context.directRunParallelHtml({parallel:{id:'r',jobs:[{taskId:'a',status:'running',title:'分支A',
    activity:{label:message},deliveryActivity:{status:'waiting',message,at:new Date(Date.now()-120000).toISOString()}}]}});
  assert.match(html,/等待补充或产物变化/);
  assert.match(html,/已等待 2 分/);
  assert.equal(html.split(message).length-1,1);
  assert.doesNotMatch(html,/· 执行中/);
});

test('top progress detects delivery waiting from legacy snapshots and suppresses active ETA',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunProgressText('),source.indexOf('\nfunction directRunVisibleError('));
  const helpers=source.slice(source.indexOf('function jobHasActiveWork('),source.indexOf('function directRunDeliveryWaitState('));
  const context=vm.createContext({Date,directRunDurationLabel:ms=>`${Math.floor(ms/60000)} 分`,directRunStatusLabel:String});
  vm.runInContext(helpers+fn,context);
  const text=context.directRunProgressText({status:'running',createdAt:new Date(Date.now()-3600000).toISOString(),progress:{phase:'parallel',label:'正在执行拆分任务（0/2 完成，2 进行中）',elapsedMs:3600000,overEstimate:true,sampleCount:6},
    parallel:{jobs:[{status:'running',deliveryActivity:{status:'waiting'}},{status:'running',deliveryActivity:{status:'waiting'}}]}});
  assert.match(text,/分支等待用户补充或交付条件变化/);
  assert.match(text,/2 等待/);
  assert.match(text,/任务墙钟用时 60 分/);
  assert.match(text,/模型请求已暂停/);
  assert.doesNotMatch(text,/仍在执行|预计还需/);
});

test('direct run status and typing hint describe waiting instead of active execution',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const statusFn=source.slice(source.indexOf('function directRunDeliveryWaitState('),source.indexOf('\nfunction directRunDurationLabel('));
  const typingFn=source.slice(source.indexOf('function directRunTypingLabel('),source.indexOf('\nfunction directRunNodeKey('));
  const helpers=source.slice(source.indexOf('function jobHasActiveWork('),source.indexOf('function directRunDeliveryWaitState('));
  const context=vm.createContext({directRunStatusLabel:String});
  vm.runInContext(helpers+statusFn+typingFn,context);
  const run={status:'running',progress:{phase:'parallel'},parallel:{jobs:[{status:'running',deliveryActivity:{status:'waiting'}},{status:'running',deliveryActivity:{status:'waiting'}}]}};
  assert.match(context.directRunDialogStatusLabel(run),/等待交付条件变化/);
  assert.match(context.directRunTypingLabel(run),/模型请求已暂停/);
  assert.doesNotMatch(context.directRunTypingLabel(run),/正在执行.*等待下一段输出/);
});

test('top progress uses live branches instead of a stale checkpoint label',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunProgressText('),source.indexOf('\nfunction directRunVisibleError('));
  const helpers=source.slice(source.indexOf('function jobHasActiveWork('),source.indexOf('function directRunDeliveryWaitState('));
  const context=vm.createContext({Date,directRunDurationLabel:String,directRunStatusLabel:String});vm.runInContext(helpers+fn,context);
  const text=context.directRunProgressText({status:'running',progress:{phase:'delegating',label:'正在保存分工检查点，子任务尚未启动'},parallel:{id:'active',status:'running',jobs:[{taskId:'a',status:'running'},{taskId:'b',status:'queued'}]}});
  assert.match(text,/正在执行拆分任务.*1 进行中/);assert.doesNotMatch(text,/尚未启动/);
});

test('an in-flight model request outranks a stale delivery wait in every progress label',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const progressFn=source.slice(source.indexOf('function directRunProgressText('),source.indexOf('\nfunction directRunVisibleError('));
  const statusFn=source.slice(source.indexOf('function directRunDeliveryWaitState('),source.indexOf('\nfunction directRunDurationLabel('));
  const typingFn=source.slice(source.indexOf('function directRunTypingLabel('),source.indexOf('\nfunction directRunNodeKey('));
  const helpers=source.slice(source.indexOf('function jobHasActiveWork('),source.indexOf('function directRunDeliveryWaitState('));
  const context=vm.createContext({Date,directRunDurationLabel:ms=>`${Math.floor(ms/60000)} 分`,directRunStatusLabel:String});
  vm.runInContext(helpers+progressFn+statusFn+typingFn,context);
  const jobs=[{taskId:'a',status:'running',deliveryActivity:{status:'waiting'},requestActivity:{status:'generating'},activeModelRequests:1},
    {taskId:'b',status:'running',deliveryActivity:{status:'waiting'},requestActivity:{status:'waiting'}}];
  const run={status:'running',progress:{phase:'delegating',label:'正在保存分工检查点'},parallel:{id:'active',status:'running',jobs}};
  const waitState=context.directRunDeliveryWaitState(run);
  assert.equal(waitState.waiting,0);
  assert.equal(waitState.running,2);
  assert.equal(waitState.allWaiting,false);
  const text=context.directRunProgressText({...run,progress:{phase:'delegating',label:'正在保存分工检查点',elapsedMs:60000,overEstimate:true,sampleCount:6}});
  assert.match(text,/2 进行中/);
  assert.doesNotMatch(text,/模型请求已暂停/);
  assert.doesNotMatch(context.directRunTypingLabel(run),/模型请求已暂停/);
});

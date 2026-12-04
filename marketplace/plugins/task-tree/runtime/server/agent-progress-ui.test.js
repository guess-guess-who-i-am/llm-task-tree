import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('branch cards expose strategy, compaction and communication without leaking HTML',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunParallelHtml('),source.indexOf('\nfunction directRunCompletionNotice('));
  const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const context=vm.createContext({escapeHtml:escape,attr:escape});
  vm.runInContext(fn,context);
  const html=context.directRunParallelHtml({parallel:{id:'run',coordination:{message:'<定点恢复>，其它分支继续'},jobs:[{taskId:'a',status:'running',title:'分支A',
    communication:{label:'已收到 2 条回复'},executionStrategy:{reason:'<接口待确认>'},contextActivity:{message:'本分支压缩完成'},
    deliveryActivity:{status:'action-required',message:'<交付条件错误>，不是API慢'}}]}});
  assert.match(html,/已收到 2 条回复/);assert.match(html,/本分支压缩完成/);
  assert.match(html,/执行方式：&lt;接口待确认&gt;/);assert.ok(!html.includes('<接口待确认>'));
  assert.match(html,/查看进展 \/ 对话/);
  assert.match(html,/协调器：&lt;定点恢复&gt;，其它分支继续/);
  assert.match(html,/交付阻塞：&lt;交付条件错误&gt;，不是API慢/);
  assert.equal(context.directRunParallelHtml({}), '');
});

test('top progress uses live branches instead of a stale checkpoint label',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunProgressText('),source.indexOf('\nfunction directRunVisibleError('));
  const context=vm.createContext({Date,directRunDurationLabel:String,directRunStatusLabel:String});vm.runInContext(fn,context);
  const text=context.directRunProgressText({status:'running',progress:{phase:'delegating',label:'正在保存分工检查点，子任务尚未启动'},parallel:{id:'active',status:'running',jobs:[{taskId:'a',status:'running'},{taskId:'b',status:'queued'}]}});
  assert.match(text,/正在执行拆分任务.*1 进行中/);assert.doesNotMatch(text,/尚未启动/);
});


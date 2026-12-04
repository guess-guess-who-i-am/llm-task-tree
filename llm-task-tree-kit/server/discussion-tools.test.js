import test from 'node:test';import assert from 'node:assert/strict';
import {runReadOnlyDiscussion,isDiscussionToolRequest} from './discussion-tools.js';
import {createReadingLibrary} from './reading-library.js';
import os from 'node:os';
test('screenshot search JSON is executed and reading receipts survive through the final answer',async()=>{
 const readingLibrary=createReadingLibrary({projectRoot:os.tmpdir(),sources:[{key:'tree.md#DETAIL',title:'资料',fields:{Notes:'TREE_FACT=纵向病史与治疗反应'},references:[]}],chapters:[]});let calls=0,searches=0;
 const result=await runReadOnlyDiscussion({messages:[{role:'system',content:'讨论'},{role:'user',content:'医生如何分析？'}],readingLibrary,includeWeb:true,search:async request=>{searches++;assert.equal(request.includeWeb,true);assert.equal(request.topK,20);return {results:[{url:'https://example.test/clinical',snippet:'SEARCH_FACT=实际来源'}]};},complete:async messages=>{
  calls++;if(calls===1)return {text:'{"tool":"reading_read","key":"node:tree.md#DETAIL"}'};
  if(calls===2){assert.match(messages.at(-1).content,/TREE_FACT/);return {text:'{"tool":"search","query":"精神科 临床推理 纵向病史 治疗反应 数据集 DAIC-WOZ E-DAIC MIMIC","includeWeb":true,"topK":20}'};}
  const context=JSON.stringify(messages);assert.match(context,/TREE_FACT/);assert.match(context,/SEARCH_FACT/);return {text:'结合纵向病史、治疗反应与已查来源，医生逐步形成解释。'};
 }});assert.equal(result.answer,'结合纵向病史、治疗反应与已查来源，医生逐步形成解释。');assert.equal(calls,3);assert.equal(searches,1);assert.equal(result.toolEvents.length,1);
});
test('unknown and write operations are returned to the model as unavailable, never shown or executed',async()=>{
 let calls=0;const result=await runReadOnlyDiscussion({messages:[{role:'system',content:'只读讨论'}],search:async()=>{throw Error('must not search');},complete:async messages=>{
  if(++calls===1)return {text:'{"tool":"write_file","path":"x","content":"bad"}'};assert.match(messages.at(-1).content,/只读/);return {text:'这里先讨论修改思路。'};
 }});assert.equal(result.answer,'这里先讨论修改思路。');assert.equal(calls,2);
});
test('search failures support correction, cancellation stops and user-disabled web remains disabled',async()=>{
 const controller=new AbortController();let calls=0;
 const result=await runReadOnlyDiscussion({messages:[{role:'system',content:'讨论'}],signal:controller.signal,includeWeb:false,search:async request=>{assert.equal(request.includeWeb,false);throw Error('连接失败');},complete:async messages=>{
  if(++calls===1)return {text:'{"tool":"search","query":"病史","includeWeb":true}'};assert.match(messages.at(-1).content,/连接失败/);return {text:'现有资料说明病史，外部结论仍待查证。'};
 }});assert.match(result.answer,/现有资料/);controller.abort(Error('用户取消'));await assert.rejects(runReadOnlyDiscussion({messages:[{role:'system',content:'讨论'}],signal:controller.signal,complete:async()=>({text:'unused'})}),/用户取消/);
 assert.equal(isDiscussionToolRequest('{"tool":"search","query":"病史"}'),true);assert.equal(isDiscussionToolRequest('示例 {"tool":"search"}'),false);
});
test('repeated search is reused and distinct searches stop executing at the declared bound',async()=>{
 let calls=0,searches=0;
 const result=await runReadOnlyDiscussion({messages:[{role:'system',content:'讨论'}],search:async()=>{searches++;return {results:[]};},complete:async messages=>{
  calls++;if(calls<=2)return {text:'{"tool":"search","query":"相同关键词"}'};
  if(calls<=5)return {text:JSON.stringify({tool:'search',query:'关键词'+calls})};
  assert.match(messages.at(-1).content,/三次检索/);return {text:'目前查到的资料支持这个分析。'};
 }});assert.equal(searches,3);assert.equal(calls,6);assert.match(result.answer,/支持/);
});
test('mixed or malformed tool output is corrected, never executed or returned as an answer',async()=>{
 let calls=0,searches=0;
 const result=await runReadOnlyDiscussion({messages:[{role:'system',content:'讨论'}],search:async()=>{searches++;return {};},complete:async messages=>{
  if(++calls===1)return {text:'{"tool":"search","query":"病史"} invented receipt'};
  assert.match(messages.at(-1).content,/尚未执行/);return {text:'病史与治疗反应需要结合分析。'};
 }});assert.equal(searches,0);assert.match(result.answer,/结合/);
 await assert.rejects(runReadOnlyDiscussion({messages:[{role:'system',content:'讨论'}],complete:async()=>({text:'{"tool":"search" broken'})}),/尚未形成回答/);
});
test('native tree reads and searches complete in one model session without reinitializing hooks',async()=>{
 let sessions=0,reads=0;const result=await runReadOnlyDiscussion({messages:[{role:'system',content:'讨论'}],readingLibrary:{execute:async request=>{reads++;assert.equal(request.key,'node:root');return {content:'TREE_NATIVE=治疗反应'};}},search:async()=>({results:[{title:'真实检索'}]}),complete:async(messages,{tools,toolHandler})=>{
  sessions++;const names=tools.map(t=>t.function.name);assert.ok(names.includes('reading_read')&&names.includes('search'));assert.ok(!names.includes('write_file'));
  const read=await toolHandler('reading_read',{key:'node:root'});assert.match(read.content,/TREE_NATIVE/);const found=await toolHandler('search',{query:'治疗反应'});assert.equal(found.results.length,1);return {text:'治疗反应帮助形成判断。'};
 }});assert.equal(sessions,1);assert.equal(reads,1);assert.match(result.answer,/形成判断/);
});

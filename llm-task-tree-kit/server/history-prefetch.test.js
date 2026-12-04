import test from 'node:test';
import assert from 'node:assert/strict';
import {prefetchHistory} from './history-prefetch.js';
import {projectActiveUserHistory} from './active-user-history.js';
import {estimateContextTokens} from './deepseek-context.js';

const source=[{role:'system',content:'当前宿主规则'},
  {role:'user',content:'给出两种检索方案'},
  {role:'assistant',content:'春芽是线性扫描，银杉是倒排索引；方案二用银杉。'},
  {role:'user',content:'结果文件叫什么'}, {role:'assistant',content:'report.md'},
  {role:'user',content:'按前面第二个检索方案，代号和算法是什么'}];
const run=(originalMessages=source,extras=[],maxInputTokens=200000)=>{
  const messages=[...projectActiveUserHistory(originalMessages).messages,...extras];
  return prefetchHistory({originalMessages,messages,query:originalMessages.findLast(m=>m.role==='user').content,maxInputTokens});
};
test('prefetch restores complete originals in original roles/order without modifying the archive',()=>{
  const raw=JSON.stringify(source),extra={role:'system',content:'最新执行范围'};
  const result=run(source,[extra]);
  assert.equal(result.stats.restoredMessages,1);
  assert.deepEqual(result.messages,[...source,extra]);
  assert.equal(result.messages[2],source[2]);
  assert.equal(JSON.stringify(source),raw);
  assert.equal(result.stats.modelCalls,0);
});
test('automatic retrieval never exceeds configured compaction threshold or truncates sources',()=>{
  const messages=projectActiveUserHistory(source).messages;
  const limit=estimateContextTokens(messages)+1;
  const result=run(source,[],limit);
  assert.equal(result.stats.status,'budget');
  assert.equal(result.stats.restoredMessages,0);
  assert.deepEqual(result.messages,messages);
});
test('prefetch costs include the real tool schemas and per-turn material',()=>{
  const originalMessages=source,messages=projectActiveUserHistory(source).messages;
  const result=prefetchHistory({originalMessages,messages,query:source.at(-1).content,
    tools:[{description:'large schema'.repeat(1000)}],maxInputTokens:estimateContextTokens(source)+1});
  assert.equal(result.stats.status,'budget');
  assert.equal(result.stats.restoredMessages,0);
});
test('irrelevant history is omitted and a novel task has no recovery requirement',()=>{
  const novel=[...source.slice(0,-1),{role:'user',content:'现在计算七乘九'}];
  const result=run(novel);
  assert.equal(result.stats.restoredMessages,0);
  assert.equal(result.stats.status,'no-match');
  assert.ok(!result.messages.includes(source[2]));
});
test('an adjacent correction episode does not automatically bring back unrelated process narration',()=>{
  const original=[{role:'user',content:'端口配置 {"port":1}'},
    {role:'assistant',content:'过时旁白'}, {role:'user',content:'最新更正：{"port":3}'},
    {role:'assistant',content:'方案二：保存结果'}, {role:'user',content:'按方案二继续'}];
  const result=run(original);
  assert.ok(!result.messages.some(m=>m.content==='过时旁白'));
  assert.ok(result.messages.some(m=>m.content==='方案二：保存结果'));
});
test('identical text messages retain their individual chronology',()=>{
  const repeated=[...source.slice(0,3),{role:'user',content:'另一个文件'},
    {...source[2]},...source.slice(3)];
  const result=run(repeated);
  assert.equal(result.messages.filter(m=>m.content===source[2].content).length,2);
  assert.deepEqual(result.messages,repeated);
});
test('tool call and result pairing and multimodal input are preserved',()=>{
  const call={role:'assistant',content:'检索方案调用',tool_calls:[{id:'c',type:'function',function:{name:'read_file',arguments:'{}'}}]};
  const receipt={role:'tool',tool_call_id:'c',content:'真实工具回执'};
  const image={role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,x'}}]};
  const original=[...source.slice(0,-1),call,receipt,image,source.at(-1)];
  const result=run(original);
  assert.equal(result.messages.indexOf(receipt),result.messages.indexOf(call)+1);
  assert.ok(result.messages.includes(image));
  assert.ok(result.messages.includes(source[2]));
});
test('a multimodal current request retrieves using text only and preserves the image exactly',()=>{
  const image={role:'user',content:[{type:'text',text:'前面的第二个检索方案是什么'},
    {type:'image_url',image_url:{url:'data:image/png;base64,PRIVATE_IMAGE'}}]};
  const originalMessages=[...source.slice(0,-1),image];
  const messages=projectActiveUserHistory(originalMessages).messages;
  const result=prefetchHistory({originalMessages,messages,query:image.content,maxInputTokens:200000});
  assert.equal(result.stats.restoredMessages,1);
  assert.equal(result.messages.at(-1),image);
  assert.ok(result.messages.includes(source[2]));
});
test('a latest correction remains later than restored suggestions with no priority elevation',()=>{
  const correction={role:'user',content:'更正：不用银杉，检索方案改用春芽'};
  const original=[...source.slice(0,3),correction,...source.slice(3)];
  const result=run(original);
  assert.ok(result.messages.indexOf(correction)>result.messages.indexOf(source[2]));
  assert.equal(result.messages.filter(m=>m.role==='system').length,1);
});

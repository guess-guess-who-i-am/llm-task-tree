import test from 'node:test';
import assert from 'node:assert/strict';
import { projectActiveUserHistory,appendHostAssignment } from './active-user-history.js';

test('all user requirements survive, old narration drops, latest reply remains; archive is unchanged', () => {
  const source = [{ role:'user', content:'验收要求：中文，无损导出' }, {role:'assistant',content:'过时的过程'},
    {role:'user',content:'新增附件支持'}, {role:'assistant',content:'方案二是树加历史'}, {role:'user',content:'用方案二'}];
  const raw = JSON.stringify(source);
  const projection = projectActiveUserHistory(source);
  assert.deepEqual(projection.messages.map(m=>m.content), ['验收要求：中文，无损导出','新增附件支持','方案二是树加历史','用方案二']);
  assert.equal(JSON.stringify(source), raw);
});
test('unscoped JSON corrections retain original user text and order rather than guessing object identity', () => {
  const messages = [{role:'user',content:'不改接口。配置完整JSON：{"port":1,"options":{"a":2},"caption":"花括号}可用"} 保留验收'},
    {role:'user',content:'最新更正：{"port":3}'}];
  const result = projectActiveUserHistory(messages).messages;
  assert.ok(result[0].content.includes('"port":1'));
  assert.ok(result[0].content.includes('"options":{"a":2}'));
  assert.ok(result[0].content.includes('保留验收'));
  assert.deepEqual(result[1], messages[1]);
});
test('natural-language corrections, quoted JSON examples, large text and attachments are not guessed away', () => {
  const messages = [{role:'user',content:'例如 {"port":1}；原要求'+ '整段保留'.repeat(10000),attachments:[{id:'image'}]},
    {role:'user',content:'这个地方改一下，暂时不要上次那个方法'}];
  assert.deepEqual(projectActiveUserHistory(messages).messages, messages);
});
test('current tool calls, receipts, vision input and current answer keep exact protocol objects', () => {
  const messages=[{role:'system',content:'全局'}, {role:'user',content:'本轮'},
    {role:'assistant',content:null,tool_calls:[{id:'x'}]}, {role:'tool',tool_call_id:'x',content:'成功'},
    {role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,x'}}]}, {role:'assistant',content:'本轮进度'}];
  assert.deepEqual(projectActiveUserHistory(messages).messages,messages);
});

test('only authenticated host contract copies collapse; repeated real user requirements survive', () => {
  const assignment={origin:'host-assignment',runId:'run',taskId:'leaf',generation:1,contractHash:'a'.repeat(64)};
  const host=content=>({role:'user',content,hostAssignment:assignment});
  const user={role:'user',content:'再检查一次，不删除原始资料'};
  const source=[host('完整分工'),{role:'assistant',content:'第一次执行'},user,
    host('完整分工'),{role:'assistant',content:'返修执行'},user,host('完整分工')];
  const before=JSON.stringify(source),result=projectActiveUserHistory(source);
  assert.equal(result.messages.filter(m=>m.hostAssignment).length,1);
  assert.equal(result.messages.filter(m=>!m.hostAssignment&&m.role==='user').length,2);
  assert.equal(JSON.stringify(source),before);
});

test('a changed host contract supersedes only its own generation, never other tasks or unmarked messages',()=>{
  const host=(taskId,generation,content)=>({role:'user',content,hostAssignment:{origin:'host-assignment',runId:'run',taskId,generation,contractHash:'a'.repeat(64)}});
  const source=[host('a',1,'旧合同'),host('b',1,'其他分支'),{role:'user',content:'旧合同'},host('a',1,'新合同'),host('a',2,'第二代')];
  assert.deepEqual(projectActiveUserHistory(source).messages.map(m=>m.content),['其他分支','旧合同','新合同','第二代']);
});

test('host changes back to an older contract append the restored version, while untagged identical user text never deduplicates',()=>{
 const identity={runId:'run',taskId:'a',generation:1};
 let source=appendHostAssignment([],'A',identity);
 source=appendHostAssignment([...source,{role:'assistant',content:'完成A'}],'B',identity);
 source=appendHostAssignment([...source,{role:'assistant',content:'完成B'}],'A',identity);
 assert.equal(source.at(-1).content,'A');
 assert.deepEqual(projectActiveUserHistory(source).messages.filter(m=>m.hostAssignment).map(m=>m.content),['A']);
 const user=[{role:'user',content:'【Task Tree · Isolated Parallel Worker】用户粘贴的文本'}];
 assert.equal(appendHostAssignment(user,user[0].content).length,2);
});

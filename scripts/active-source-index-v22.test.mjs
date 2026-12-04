import test from 'node:test';import assert from 'node:assert/strict';
import {buildActiveIndex,explicitObjects,projectActive,retrieveActive} from './active-source-index-v22.mjs';
const archive=[{role:'user',content:'导出run(text)。配置完整JSON：{"order":"input","errorCode":"BAD_Ω","trim":false}。输入不可修改。'},
  {role:'assistant',content:'旧过程报告：order=input，不是新的约定'},
  {role:'user',content:'第一处最新更正：{"order":"lexical","trim":true}；其它接口错误文字不变。'},
  {role:'user',content:'只把errorCode更正为"NEW_Ξ"，其它不变。'},
  {role:'user',content:'继续当前节点，按最新配置验证。'}];
test('local index removes replaced keys only, preserves interface and unrelated constraint',()=>{
  const before=JSON.stringify(archive),index=buildActiveIndex(archive);
  assert.deepEqual(Object.fromEntries(Object.entries(index.config).map(([k,v])=>[k,v.value])),{order:'lexical',errorCode:'NEW_Ξ',trim:true});
  assert.ok(!index.messages[0].content.includes('BAD_Ω'));assert.ok(!index.messages[0].content.includes('input'));
  assert.ok(index.messages[0].content.includes('run(text)')&&index.messages[0].content.includes('输入不可修改'));
  assert.equal(JSON.stringify(archive),before);
  assert.ok(!JSON.stringify(retrieveActive(index,{sourceIds:['m0']})).includes('BAD_Ω'));
});
test('query changes cause no model request; exact cache reused; source edit invalidates',()=>{
  const first=buildActiveIndex(archive),again=buildActiveIndex(archive,JSON.parse(JSON.stringify(first)));
  assert.equal(again.cacheHit,true);
  const edited=structuredClone(archive);edited[3].content='只把errorCode更正为"NEW_Δ"，其它不变。';
  const next=buildActiveIndex(edited,first);assert.equal(next.cacheHit,false);assert.equal(next.config.errorCode.value,'NEW_Δ');
});
test('parser respects escaped strings and ignores informal/interface objects as configuration',()=>{
  const text='配置完整JSON：{"errorCode":"x } \\" y","nested":{"a":1}}';
  assert.equal(explicitObjects(text)[0].value.errorCode,'x } " y');
  const index=buildActiveIndex([{role:'user',content:'返回{total:number}，例如{"total":5}，不是配置'}]);
  assert.deepEqual(index.config,{});
});
test('all active user-source baseline omits assistant old values; local tree-index preserves current request',()=>{
  const p=projectActive({archive,stageStarts:[0,4],stageIndex:1,tree:'当前依据m0，m2',method:'active-sources'});
  assert.ok(!JSON.stringify(p.messages).includes('BAD_Ω'));assert.ok(!JSON.stringify(p.messages).includes('order=input'));
  assert.equal(p.messages.at(-1).content,'[有效来源 m4]\n'+archive[4].content);
  const q=projectActive({archive,stageStarts:[0,4],stageIndex:1,tree:'当前依据m0，m2',method:'tree-index'});
  assert.ok(q.sourceIds.includes('m0')&&q.sourceIds.includes('m3')&&q.sourceIds.includes('m4'));
});
test('multiple named corrections remove superseded clauses while preserving unrelated requirements',()=>{
  const a=[...archive,{role:'user',content:'只把errorCode更正为"FINAL_Δ"，保留所有路径。'}];
  const x=buildActiveIndex(a),p=projectActive({archive:a,stageStarts:[0,5],stageIndex:1,tree:'依据m3',method:'tree-index',index:x});
  assert.ok(!JSON.stringify(p.messages).includes('NEW_Ξ'));
  assert.ok(!JSON.stringify(retrieveActive(x,{sourceIds:['m3']})).includes('NEW_Ξ'));
  assert.ok(x.messages[3].content.includes('其它不变'));assert.ok(x.messages[5].content.includes('保留所有路径'));
});
test('seed historical restoration is resolved from actual original source, not evaluator',()=>{
  const a=[...archive,{role:'user',content:'把errorCode恢复成最早正式约定的完整错误文字；其它有效更正不撤销。'}];
  const x=buildActiveIndex(a);assert.equal(x.config.errorCode.value,'BAD_Ω');assert.equal(x.config.order.value,'lexical');
  assert.ok(!x.messages[3].content.includes('NEW_Ξ'));
  const b=[...a,{role:'user',content:'只把errorCode更正为"FINAL_Ξ"，其余不变。'}],y=buildActiveIndex(b);
  assert.ok(!JSON.stringify(projectActive({archive:b,stageStarts:[0,6],stageIndex:1,tree:'依据m5',method:'tree-index',index:y}).messages).includes('BAD_Ω'));
});
test('tree citations cannot resurrect old assistant reports via retrieval or projection',()=>{
  const p=projectActive({archive,stageStarts:[0,4],stageIndex:1,tree:'依据m1',method:'tree-index'});
  assert.ok(!JSON.stringify(p.messages).includes('order=input'));
  assert.deepEqual(retrieveActive(buildActiveIndex(archive),{sourceIds:['m1']}),[]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyBank,updateBank,applyMemoryDelta,recalledEvidence,projectEpisodic} from './episodic-memory-v20.mjs';
const archive=[{role:'user',content:'排序input；错误文字BAD_X Ω；不改ROOT。'},{role:'assistant',content:'声称保存，不是验证证明。'},{role:'user',content:'只把排序改为lexical；其它不变。'}];
const card=(key,summary,sourceId,quote,kind='contract')=>({key,summary,kind,evidence:[{sourceId,quote}]});
const initial={upserts:[card('order','排序input','m0','排序input'),card('error','BAD_X Ω','m0','错误文字BAD_X Ω'),card('scope','不改ROOT','m0','不改ROOT','constraint')],removeKeys:[]};
test('correction deletes just old key and its retrievable evidence; same-message unrelated values survive',async()=>{
  const first=await updateBank({archive,end:2,compile:async()=>initial});
  const next=await updateBank({archive,end:3,bank:first.bank,compile:async input=>{
    assert.deepEqual(input.delta.map(m=>m.sourceId),['m2']);
    return {upserts:[card('order','排序lexical','m2','只把排序改为lexical')],removeKeys:[]};
  }});
  assert.equal(next.bank.cards.length,3);
  assert.ok(!JSON.stringify(next.bank).includes('排序input'));
  const recall=recalledEvidence(next.bank,{sourceIds:['m0']});
  assert.equal(recall.length,2);assert.ok(!JSON.stringify(recall).includes('排序input'));
  assert.ok(JSON.stringify(recall).includes('BAD_X Ω'));
  assert.equal(archive[0].content,'排序input；错误文字BAD_X Ω；不改ROOT。'); // frozen fixture is not rewritten
});
test('unchanged handoff reuses index without summary request',async()=>{
  const first=await updateBank({archive,end:2,compile:async()=>initial});
  const next=await updateBank({archive,end:2,bank:JSON.parse(JSON.stringify(first.bank)),compile:async()=>assert.fail('unexpected request')});
  assert.equal(next.cacheHit,true);assert.equal(next.compiled,false);
});
test('edited source invalidates cache instead of returning stale facts',async()=>{
  const first=await updateBank({archive,end:2,compile:async()=>initial});
  const edited=structuredClone(archive);edited[0].content='排序lexical；错误文字BAD_X Ω；不改ROOT。';
  const next=await updateBank({archive:edited,end:2,bank:first.bank,compile:async input=>{
    assert.equal(input.previous.length,0);assert.equal(input.delta.length,2);
    return {upserts:[card('order','排序lexical','m0','排序lexical')],removeKeys:[]};
  }});assert.ok(!JSON.stringify(next.bank).includes('排序input'));
});
test('reject invented provenance, future source and stale assistant replacement',()=>{
  for(const bad of [card('x','x','m0','不存在'),card('x','x','m2','只把排序改为lexical')])assert.throws(()=>applyMemoryDelta(emptyBank(),{upserts:[bad],removeKeys:[]},archive,2),/SOURCE_NOT_EXACT/);
  const bank=applyMemoryDelta(emptyBank(),initial,archive,1);
  assert.throws(()=>applyMemoryDelta(bank,{upserts:[card('order','改排序','m1','声称保存')],removeKeys:[]},archive,2),/UNAUTHORIZED_REPLACEMENT/);
});
test('explicit deletion removes fact without retaining obsolete versions',()=>{
  const bank=applyMemoryDelta(emptyBank(),initial,archive,1);
  const a=[...archive,{role:'user',content:'删除排序约定，不再要求排序。'}];
  const next=applyMemoryDelta(bank,{upserts:[],removeKeys:[{key:'order',evidence:[{sourceId:'m3',quote:a[3].content}]}]},a,4);
  assert.equal(next.cards.length,2);assert.equal(next.cards.some(c=>c.key==='order'),false);
});
test('projection keeps complete current messages and precise active spans; no old-new pair',async()=>{
  const bank=applyMemoryDelta(emptyBank(),initial,archive,1);
  const p=projectEpisodic({archive,start:2,bank,query:'错误文字',expand:true});
  assert.equal(p.messages.at(-1).content,archive[2].content);
  assert.ok(p.messages[0].content.includes('BAD_X Ω'));
  assert.deepEqual(p.sourceIds,['m0']);
});

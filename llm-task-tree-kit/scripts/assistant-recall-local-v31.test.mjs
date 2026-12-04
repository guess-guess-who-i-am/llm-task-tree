import test from 'node:test';
import assert from 'node:assert/strict';
import {buildLocalIndex,retrieveLocal,restoreSources} from './assistant-recall-local-v31.mjs';
import {retrievalFixture,scoreSources} from './experiment-retrieval-local-v31.mjs';
test('restoration is exact, deduplicated, validates typed source IDs and never mutates archive',()=>{
 const archive=[{role:'user',content:'讨论退款'},{role:'assistant',content:'标签  Ω\n完整约定'},{role:'user',content:'接受第二种'}],copy=structuredClone(archive),index=buildLocalIndex(archive);
 const r=restoreSources(index,['m1','m1'],{adjacent:true});assert.deepEqual(r.sourceIds,['m0','m1','m2']);assert.equal(r.sources[1].content,archive[1].content);assert.deepEqual(archive,copy);assert.throws(()=>restoreSources(index,['currentTree']),/UNKNOWN_MESSAGE_SOURCE/);
});
test('scope metadata prevents same-term another-node pollution and exact reads stay available',()=>{
 const archive=[{role:'user',nodeId:'A',content:'退款接口'},{role:'assistant',nodeId:'A',content:'采用接口甲'},{role:'user',nodeId:'B',content:'退款接口'},{role:'assistant',nodeId:'B',content:'采用接口乙'}],index=buildLocalIndex(archive);
 assert.deepEqual(retrieveLocal(index,{query:'退款接口',nodeId:'A',method:'scene'}).sourceIds,['m0','m1']);assert.deepEqual(retrieveLocal(index,{sourceIds:['m3']}).sourceIds,['m2','m3']);
});
test('top-k chooses whole episodes, not clipped text, and uncertainty is explicit',()=>{
 const long='库存'.repeat(2000),index=buildLocalIndex([{role:'user',content:'库存'},{role:'assistant',content:long},{role:'user',content:'接受第二种'}]);
 const r=retrieveLocal(index,{query:'库存',k:1});assert.equal(r.sources.find(s=>s.id==='m1').content,long);assert.ok(r.sourceIds.includes('m2'));assert.equal(r.modelCalls,0);assert.equal(r.billableTokens,0);assert.equal(retrieveLocal(index,{query:'zzunfindable'}).uncertain,true);
});
test('fixture oracle is separate, source metric rejects omission even when ratio is tiny',()=>{
 const f=retrievalFixture(3);assert.equal('gold' in f.input,false);const index=buildLocalIndex(f.input.archive),full=retrieveLocal(index,{query:f.input.query,method:'full'});
 assert.equal(scoreSources(full,f.gold,index.sources.length).recall,1);assert.equal(scoreSources({sourceIds:[]},f.gold,index.sources.length).allRequired,false);
});
test('indirect acceptance recovers its antecedent without recursive archive expansion',()=>{
 const index=buildLocalIndex([{role:'user',content:'预算报告'},{role:'assistant',content:'输出精确标签 Ω'},{role:'user',content:'接受报告约定'},{role:'assistant',content:'好的'},{role:'user',content:'展示其它布局'},{role:'assistant',content:'另一分支'}]);
 const r=retrieveLocal(index,{query:'接受约定',k:1});assert.ok(r.sourceIds.includes('m1'));assert.ok(!r.sourceIds.includes('m5'));
});

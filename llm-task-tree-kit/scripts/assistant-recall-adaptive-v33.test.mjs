import test from 'node:test';
import assert from 'node:assert/strict';
import {buildLocalIndex} from './assistant-recall-local-v31.mjs';
import {retrieveAdaptive} from './assistant-recall-adaptive-v33.mjs';
test('does not silently drop fifth or later obligation in node scope',()=>{
 const archive=Array.from({length:20},(_,i)=>({role:i%2?'assistant':'user',content:'约定标记 '+i,nodeId:'A'}));archive.push({role:'assistant',content:'其它约定',nodeId:'B'});
 const r=retrieveAdaptive(buildLocalIndex(archive),{query:'落实全部约定',nodeId:'A'});assert.equal(r.sources.length,20);assert.equal(r.policy,'node-scene');assert.equal(r.billableTokens,0);
});
test('missing metadata does not filter originals or claim completeness; lexical miss returns full scope',()=>{
 const archive=[{role:'user',content:'abc'},{role:'assistant',content:'exact Ω'}],index=buildLocalIndex(archive);
 const r=retrieveAdaptive(index,{query:'zzz',nodeId:'A'});assert.equal(r.uncertain,true);assert.deepEqual(r.sourceIds,['m0','m1']);assert.equal(r.policy,'full-scope-fallback');
});

import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
import {emptyBank,applyMemoryDelta} from './episodic-memory-v25.mjs';
import path from 'node:path';
import {studyFixture} from './study-fixture.mjs';
const archive=[{role:'user',content:'不改ROOT，保留原接口。'},{role:'assistant',content:'声称测试1例通过。'},{role:'assistant',content:'声称新测试2例通过，未经独立验证。'}];
const card=(kind,summary,id,quote)=>({key:'N/item',kind,summary,evidence:[{sourceId:id,quote}]});
test('assistant progress can replace older claimed progress without gaining proof status',()=>{
 const a=applyMemoryDelta(emptyBank(),{upserts:[card('progress','声称1例','m1',archive[1].content)],removeKeys:[]},archive,2);
 const b=applyMemoryDelta(a,{upserts:[card('progress','声称2例，未经验证','m2',archive[2].content)],removeKeys:[]},archive,3);
 assert.equal(b.cards[0].summary,'声称2例，未经验证');assert.equal(b.cards[0].evidence[0].sourceId,'m2');assert.ok(!JSON.stringify(b.cards).includes('声称1例'));
});
test('assistant cannot replace user contract or downgrade its kind to bypass authorization',()=>{
 const a=applyMemoryDelta(emptyBank(),{upserts:[card('contract','保留原接口','m0',archive[0].content)],removeKeys:[]},archive,1);
 for(const kind of ['contract','progress'])assert.throws(()=>applyMemoryDelta(a,{upserts:[card(kind,'改接口','m2',archive[2].content)],removeKeys:[]},archive,3),/UNAUTHORIZED_REPLACEMENT/);
});
test('exact observed v20 failure is repaired without changing archived experiment',async()=>{
 const file=studyFixture(path.resolve(import.meta.dirname,'..'),'tree-dialogue-v20-episodic.json');
 const r=JSON.parse(await readFile(file,'utf8')).rows.find(r=>r.taskId==='event-idempotency'&&r.method==='index-summary');
 assert.equal(r.error,'MEMORY_UNAUTHORIZED_REPLACEMENT');
 const patch=JSON.parse(r.selectorCalls.at(-1).output),b=applyMemoryDelta(r.bank,patch,r.archive,r.archive.length);
 assert.equal(b.cards.find(c=>c.key==='N_WORK/progress/tree').evidence[0].sourceId,'m27');
 const now=JSON.parse(await readFile(file,'utf8')).rows.find(r=>r.taskId==='event-idempotency'&&r.method==='index-summary');
 assert.equal(now.error,'MEMORY_UNAUTHORIZED_REPLACEMENT');
});

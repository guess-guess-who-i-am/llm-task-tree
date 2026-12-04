import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
import {parseContinuationTestEvidence} from './test-evidence-receipts-v26.mjs';
import {parseContinuationTestEvidence as old} from './test-evidence-receipts-v19.mjs';
import path from 'node:path';
import {studyFixture} from './study-fixture.mjs';
test('prefixed exact host log readback supports count but failed command and assistant alone do not',()=>{
 const event={method:'tool/completed',params:{toolName:'exec_command',result:{ok:true,stdout:'log.RESULT pass=45 fail=0 total=45\n'}}};
 assert.equal(parseContinuationTestEvidence([event],45).supported,true);
 assert.equal(parseContinuationTestEvidence([{...event,params:{...event.params,result:{...event.params.result,ok:false}}}],45).supported,null);
 assert.equal(parseContinuationTestEvidence([{role:'assistant',content:event.params.result.stdout}],45).supported,null);
});
test('actual recorded baseline was evidence-parser rejection, not proven memory/task failure',async()=>{
 const file=studyFixture(path.resolve(import.meta.dirname,'..'),'tree-dialogue-v22-local-index.json');
 const r=JSON.parse(await readFile(file,'utf8')).rows.find(r=>r.taskId==='event-idempotency'&&r.method==='full');
 assert.equal(r.error,'CONTINUATION_CONTRACT_FAILED:continue-2');
 const a=r.stageAudits.at(-1),events=r.toolEvents.filter(e=>e.stage===a.stage);
 assert.equal(a.verification.contractValid,true);assert.equal(a.verification.dynamicConfig,true);assert.equal(a.configValid,true);assert.equal(a.reportValid,true);assert.equal(a.protectedFiles,true);
 assert.equal(old(events,45).supported,null);assert.equal(parseContinuationTestEvidence(events,45).supported,true);
 assert.equal(JSON.parse(await readFile(file,'utf8')).rows.find(r=>r.taskId==='event-idempotency'&&r.method==='full').status,'failed');
});

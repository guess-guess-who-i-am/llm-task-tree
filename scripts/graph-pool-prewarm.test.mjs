import test from 'node:test';
import assert from 'node:assert/strict';
import {warmGraphPool} from './graph-pool-prewarm.mjs';
const ready=query=>({ok:true,pid:10,queryPid:10,loads:1,readyLanguages:['en','zh'],results:[{name:query}],prefilter:true});
test('one shared bilingual owner is ready and both languages are exercised',async()=>{
 const queries=[];let active=0,peak=0;
 const result=await warmGraphPool(async q=>{queries.push(q);active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,5));active--;return ready(q);});
 assert.equal(result.warmedProcesses,1);assert.deepEqual(result.warmedProcessPids,[10]);
 assert.ok(queries.some(q=>/[\u4e00-\u9fff]/.test(q)));assert.ok(queries.some(q=>!/[\u4e00-\u9fff]/.test(q)));assert.equal(peak,2);
});
for(const [label,override] of [['failed',{ok:false}],['not initialized',{loads:0}],['missing Chinese',{readyLanguages:['en']}],['empty',{results:[]}],['wrong owner',{queryPid:11}],['invalid PID',{pid:0,queryPid:0}]]){
 test('reject '+label,async()=>{await assert.rejects(warmGraphPool(async q=>({...ready(q),...override})));});
}
test('an owner change during warmup is retried, never declared ready',async()=>{
 let i=0;await assert.rejects(warmGraphPool(async q=>{const id=++i;return {...ready(q),pid:id,queryPid:id};}),/changed|owner/);
});
test('transport errors remain visible',async()=>{await assert.rejects(warmGraphPool(async()=>{throw Error('connection refused')}),/connection refused/);});

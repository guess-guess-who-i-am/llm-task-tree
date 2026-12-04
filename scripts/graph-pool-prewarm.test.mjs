import test from 'node:test';
import assert from 'node:assert/strict';
import {warmGraphPool} from './graph-pool-prewarm.mjs';
import {readFile} from 'node:fs/promises';
test('login preheater initializes the entire pool, not one synthetic task',async()=>{
 const source=await readFile(new URL('./prewarm-agent-worker.mjs',import.meta.url),'utf8');
 assert.match(source,/await warmGraphPool\(queryGraph\)/);
 assert.doesNotMatch(source,/retrieval=await queryGraph\('task tree software engineering tools'\)/);
});
test('prewarm covers four distinct processes concurrently rather than one',async()=>{
 let active=0,peak=0;const queries=[];
 const result=await warmGraphPool(async query=>{queries.push(query);const id=queries.length;active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,10));active--;return {pid:1,queryPid:id,loads:1,ok:true};},{generation:1});
 assert.equal(peak,4);assert.equal(new Set(queries).size,4);assert.equal(result.warmedProcesses,4);assert.deepEqual(result.warmedProcessPids,[1,2,3,4]);
});
test('do not report whole pool ready after only one child is warm',async()=>{
 await assert.rejects(warmGraphPool(async()=>({pid:1,queryPid:2,loads:1})),/1\/4/);
});
test('missing load or rejected query cannot count as readiness',async()=>{
 let i=0;await assert.rejects(warmGraphPool(async()=>({queryPid:++i,loads:0})),/not fully warm/);
 await assert.rejects(warmGraphPool(async()=>{throw Error('graph unavailable')}),/graph unavailable/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForWorkerSocket} from './shared-agent-worker.js';

const missing=()=>Object.assign(new Error('connect ENOENT'),{code:'ENOENT'});

test('returns the socket as soon as the broker answers',async()=>{
 let calls=0;
 const socket=await waitForWorkerSocket(async()=>{calls+=1;if(calls<3)throw missing();return {ok:true};},{deadline:Date.now()+5000,intervalMs:5});
 assert.deepEqual(socket,{ok:true});
 assert.equal(calls,3);
});

test('gives up at its deadline instead of polling 25 ms forever',async()=>{
 const startedAt=Date.now();
 await assert.rejects(
  waitForWorkerSocket(async()=>{throw missing();},{deadline:Date.now()+120,intervalMs:10}),
  error=>error.code==='WORKER_STARTUP_TIMEOUT');
 assert.ok(Date.now()-startedAt<2000);
});

test('a spawn failure surfaces immediately instead of waiting for the deadline',async()=>{
 const failure=Object.assign(new Error('全局工具 Worker 启动失败（1）'),{code:'WORKER_STARTUP_FAILED'});
 await assert.rejects(
  waitForWorkerSocket(async()=>{throw missing();},{deadline:Date.now()+5000,intervalMs:5,startupError:()=>failure}),
  error=>error.code==='WORKER_STARTUP_FAILED');
});

test('a non-connection error is not retried',async()=>{
 await assert.rejects(
  waitForWorkerSocket(async()=>{throw Object.assign(new Error('permission denied'),{code:'EACCES'});},{deadline:Date.now()+5000,intervalMs:5}),
  error=>error.code==='EACCES');
});

test('an aborted wait stops immediately',async()=>{
 const controller=new AbortController();
 setTimeout(()=>controller.abort(new Error('用户停止')),20);
 await assert.rejects(
  waitForWorkerSocket(async()=>{throw missing();},{deadline:Date.now()+5000,intervalMs:5,signal:controller.signal}),
  /用户停止/);
});

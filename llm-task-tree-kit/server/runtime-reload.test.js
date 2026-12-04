import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeReload} from './runtime-reload.js';

const deferred=()=>{let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};};

test('a busy project is refused without draining',async()=>{
 const reload=createRuntimeReload({isBusy:()=>true,isWriting:()=>false,drain:async()=>assert.fail('must not drain'),persist:async()=>{}});
 const result=await reload.request();
 assert.equal(result.status,409);
 assert.equal(reload.active,false);
});

test('an in-flight write is refused',async()=>{
 const reload=createRuntimeReload({isBusy:()=>false,isWriting:()=>true,drain:async()=>assert.fail('must not drain'),persist:async()=>{}});
 assert.equal((await reload.request()).status,409);
});

test('an idle project drains and persists before admitting the reload',async()=>{
 const order=[];
 const reload=createRuntimeReload({isBusy:()=>false,isWriting:()=>false,drain:async()=>{order.push('drain');},persist:async()=>{order.push('persist');}});
 const result=await reload.request({checkpoint:true});
 assert.deepEqual(order,['drain','persist']);
 assert.equal(result.status,202);
 assert.equal(result.body.checkpoint,true);
 assert.equal(reload.active,false);
});

test('a drain that passes its deadline answers 409 but stays the only drain',async()=>{
 const gate=deferred();
 let drains=0,persists=0;
 const reload=createRuntimeReload({
  isBusy:()=>false,isWriting:()=>false,timeoutMs:50,
  drain:async()=>{drains+=1;await gate.promise;},
  persist:async()=>{persists+=1;}
 });
 const first=await reload.request();
 assert.equal(first.status,409);
 assert.equal(first.body.error,'RUNTIME_DRAIN_PENDING');
 assert.equal(drains,1);
 // The first drain is still running; a second request must not start another.
 const second=await reload.request();
 assert.equal(second.status,409);
 assert.equal(second.body.error,'PROJECT_BUSY');
 assert.equal(drains,1);
 gate.resolve();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(persists,1);
 const third=await reload.request();
 assert.equal(third.status,202);
 assert.equal(drains,2);
});

test('a failing drain releases admission and surfaces the error',async()=>{
 let calls=0;
 const reload=createRuntimeReload({isBusy:()=>false,isWriting:()=>false,
  drain:async()=>{calls+=1;throw new Error('drain failed');},persist:async()=>{}});
 await assert.rejects(reload.request(),/drain failed/);
 assert.equal(reload.active,false);
 const retry=createRuntimeReload({isBusy:()=>false,isWriting:()=>false,drain:async()=>{},persist:async()=>{}});
 assert.equal((await retry.request()).status,202);
 assert.equal(calls,1);
});

test('a drain that fails after the deadline does not crash the process',async()=>{
 const gate=deferred();
 const reload=createRuntimeReload({isBusy:()=>false,isWriting:()=>false,timeoutMs:30,
  drain:async()=>{await gate.promise;throw new Error('late failure');},persist:async()=>{}});
 const result=await reload.request();
 assert.equal(result.status,409);
 gate.reject(new Error('late failure'));
 await new Promise(resolve=>setTimeout(resolve,20));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForOwnersToRelease} from './execution-drain.js';

test('returns immediately when no owner is executing',async()=>{
 const startedAt=Date.now();
 const result=await waitForOwnersToRelease(new Map(),{timeoutMs:5000});
 assert.deepEqual(result,{released:true,remaining:[],aborted:false});
 assert.ok(Date.now()-startedAt<100);
});

test('waits for an owner that releases before the deadline',async()=>{
 const owners=new Map([['run-1',{}]]);
 setTimeout(()=>owners.delete('run-1'),30);
 const result=await waitForOwnersToRelease(owners,{timeoutMs:2000});
 assert.equal(result.released,true);
 assert.equal(owners.size,0);
});

test('a wedged owner is reported instead of blocking shutdown forever',async()=>{
 const owners=new Map([['run-zombie',{}],['run-2',{}]]);
 const startedAt=Date.now();
 const result=await waitForOwnersToRelease(owners,{timeoutMs:120,pollMs:10});
 assert.equal(result.released,false);
 assert.deepEqual(result.remaining,['run-zombie','run-2']);
 assert.ok(Date.now()-startedAt<1000);
});

test('an aborted wait stops polling and reports what is still owned',async()=>{
 const owners=new Map([['run-1',{}]]);
 const controller=new AbortController();
 setTimeout(()=>controller.abort(),10);
 const result=await waitForOwnersToRelease(owners,{timeoutMs:5000,pollMs:5,signal:controller.signal});
 assert.equal(result.aborted,true);
 assert.deepEqual(result.remaining,['run-1']);
});

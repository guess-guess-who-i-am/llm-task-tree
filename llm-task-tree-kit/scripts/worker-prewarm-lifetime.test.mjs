import test from 'node:test';import assert from 'node:assert/strict';
import {createPrewarmLease,runPrewarmLoop} from './worker-prewarm-lifetime.mjs';
test('repeated cycles retain one tool connection until explicit shutdown',async()=>{
 let opened=0,closed=0;const lease=createPrewarmLease(async()=>{opened++;return {worker:{pid:7},close:async()=>closed++};});
 const first=await lease.get();assert.equal(await lease.get(),first);assert.equal(opened,1);assert.equal(closed,0);
 await lease.close();await lease.close();assert.equal(closed,1);
});
test('transient failures retry serially and preserve the runtime lease',async()=>{
 let n=0,active=0,peak=0,closed=0;const failures=[],waits=[],controller=new AbortController();
 const lease=createPrewarmLease(async()=>({close:async()=>closed++}));
 await runPrewarmLoop({signal:controller.signal,intervalMs:100,retryMs:10,
  cycle:async()=>{await lease.get();active++;peak=Math.max(peak,active);try{if(++n<3)throw Error('graph unavailable');controller.abort();}finally{active--;}},
  onError:error=>failures.push(error.message),sleep:async ms=>waits.push(ms)});
 assert.equal(n,3);assert.equal(peak,1);assert.deepEqual(waits,[10,20]);assert.deepEqual(failures,['graph unavailable','graph unavailable']);assert.equal(closed,0);await lease.close();assert.equal(closed,1);
});
test('failed opens remain retryable and idle sleep responds to stop',async()=>{
 let n=0;const lease=createPrewarmLease(async()=>{if(++n===1)throw Error('not ready');return {close:async()=>{}};});
 await assert.rejects(lease.get(),/not ready/);assert.ok(await lease.get());await lease.close();
 const controller=new AbortController();let cycles=0;const started=performance.now();
 const run=runPrewarmLoop({cycle:async()=>cycles++,signal:controller.signal,onError:()=>{},intervalMs:60000});
 setTimeout(()=>controller.abort(),10);await run;assert.equal(cycles,1);assert.ok(performance.now()-started<1000);
});

test('reinstall keeps enabled login service and explicit disable remains available',async()=>{
 const {loginPrewarmEnabled}=await import('./worker-prewarm-lifetime.mjs');
 assert.equal(loginPrewarmEnabled([],'<key>KeepAlive</key><true/>'),true);
 assert.equal(loginPrewarmEnabled([],'<key>KeepAlive</key><false/>'),false);
 assert.equal(loginPrewarmEnabled(['--login'],''),true);
 assert.equal(loginPrewarmEnabled(['--no-login'],'<key>KeepAlive</key><true/>'),false);
 assert.throws(()=>loginPrewarmEnabled(['--login','--no-login']),/Choose/);
});

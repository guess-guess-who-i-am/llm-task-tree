import {normalizeVerificationCommands} from './worker-verification.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createWorkerDeliveryGuard,normalizeDeliveryContract,coordinationEvidence} from './execution-coordination.js';

const explicit=job=>({structuredOutput:JSON.stringify({verificationCommands:job.verificationCommands})});
const commands=[{id:'public-verify',command:'node verify.cjs',testWorkspace:false}];
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'early-verification-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'artifact.txt'),'bad');await writeFile(path.join(root,'verify.cjs'),`require('node:assert/strict').equal(require('node:fs').readFileSync('artifact.txt','utf8'),'good')`);return root;}

test('verification contract preserves known checks and rejects empty or duplicate ids',()=>{
 assert.deepEqual(normalizeVerificationCommands(commands),commands);
 for(const checks of [[{id:'',command:'true'}],[{id:'a',command:''}],[{id:'a',command:'true'},{id:'a',command:'true'}]])assert.throws(()=>normalizeVerificationCommands(checks));
});

test('execution-owned verification can produce ordinary build output and records a real host receipt',async t=>{
 const root=await fixture(t),job={workerPath:root,verificationCommands:[{id:'build',command:'mkdir -p build && echo compiled > build/result.txt && cat build/result.txt'}]};
 const result=await createWorkerDeliveryGuard(job,{projectRoot:root})(explicit(job));
 assert.equal(result,undefined,JSON.stringify(result));
 assert.equal(job.verificationReceipt[0].exitCode,0);
 assert.equal(await readFile(path.join(root,'build/result.txt'),'utf8'),'compiled\n');
 assert.match(await readFile(job.verificationReceipt[0].stdoutPath,'utf8'),/compiled/);
});

test('known behavior defect stays with the worker before integration, then corrected public entry succeeds',async t=>{
 const root=await fixture(t),job={workerPath:root,verificationCommands:commands};const timings=[];
 const guard=createWorkerDeliveryGuard(job,{projectRoot:root,onInspection:x=>timings.push(x)});
 assert.equal(await guard({passive:true}),undefined,'passive heartbeat must not launch checks');
 const failure=await guard(explicit(job));assert.equal(failure.status,'verification-failed');assert.match(failure.message,/public-verify/);
 assert.equal(job.verificationReceipt[0].exitCode,1);assert.equal(job.verificationReceipt[0].running,false);
 assert.equal(await readFile(path.join(root,'artifact.txt'),'utf8'),'bad');
 await writeFile(path.join(root,'artifact.txt'),'good');assert.equal(await guard(explicit(job)),undefined);
 assert.equal(job.verificationReceipt[0].exitCode,0);
 assert.equal(timings.filter(x=>x.operation==='verifyBeforeCompletion').length,2);
 const receipt=coordinationEvidence({jobs:[job]});assert.equal(receipt.jobs[0].verificationReceipt[0].exitCode,0);
 await writeFile(path.join(root,'artifact.txt'),'bad-again');assert.equal((await guard(explicit(job))).status,'verification-failed','a prior success must never suppress checking changed input');
});

test('independent checks overlap, all failures survive, and cancellation remains cancellation',async t=>{
 const root=await fixture(t),controller=new AbortController();
 const job={workerPath:root,verificationCommands:[{id:'a',command:'sleep 0.1; exit 3',testWorkspace:false},{id:'b',command:'sleep 0.1; exit 4',testWorkspace:false}]};
 const result=await createWorkerDeliveryGuard(job,{projectRoot:root,signal:controller.signal})(explicit(job));assert.equal(result.issues.length,2);
 assert.deepEqual(job.verificationReceipt.map(x=>x.exitCode),[3,4]);
 const [a,b]=job.verificationReceipt;assert.ok(Math.max(Date.parse(a.startedAt),Date.parse(b.startedAt))<Math.min(Date.parse(a.finishedAt),Date.parse(b.finishedAt)));
 controller.abort();await assert.rejects(createWorkerDeliveryGuard(job,{projectRoot:root,signal:controller.signal})(explicit(job)),{name:'AbortError'});
});

test('terminal declaration is consumed without a planner requirement; malformed declarations do not start commands',async t=>{
 const root=await fixture(t),job={workerPath:root};const guard=createWorkerDeliveryGuard(job,{projectRoot:root});
 const invalid=await guard({structuredOutput:JSON.stringify({verificationCommands:[{id:'../escape',command:'true'}]})});
 assert.equal(invalid.status,'verification-invalid');assert.equal(job.verificationReceipt,undefined);
 const result=await guard({structuredOutput:JSON.stringify({verificationCommands:commands})});
 assert.equal(result.status,'verification-failed');assert.equal(job.verificationReceipt[0].exitCode,1);
});

test('host receipts survive deletion of a merged branch workspace',async t=>{
 const source=await fixture(t),archive=await mkdtemp(path.join(os.tmpdir(),'verification-archive-'));t.after(()=>rm(archive,{recursive:true,force:true}));
 const job={workerPath:source,verificationCommands:[{id:'one',command:'echo actual-host-output',testWorkspace:false}]};
 assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:archive})(explicit(job)),undefined);
 await rm(source,{recursive:true,force:true});
 assert.match(await readFile(job.verificationReceipt[0].stdoutPath,'utf8'),/actual-host-output/);
});

test('cancelling an active verification preserves cancellation and kills its subprocess',async t=>{
 const root=await fixture(t),controller=new AbortController();
 const job={workerPath:root,verificationCommands:[{id:'long',command:'sleep 60',testWorkspace:false}]};
 const pending=createWorkerDeliveryGuard(job,{projectRoot:root,signal:controller.signal})(explicit(job));
 const timer=setTimeout(()=>controller.abort(),100);t.after(()=>clearTimeout(timer));
 await assert.rejects(pending,{name:'AbortError'});
});

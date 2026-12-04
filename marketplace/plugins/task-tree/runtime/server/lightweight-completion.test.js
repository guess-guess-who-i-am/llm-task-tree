import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createWorkerDeliveryGuard} from './execution-coordination.js';
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'lightweight-completion-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}

test('ordinary completion does not inspect missing delivery paths or demand node edits',async t=>{
 const root=await fixture(t),job={workerPath:root,deliverables:[{path:'missing.md',mode:'update',nodeIds:['ROOT']}]},samples=[];
 const guard=createWorkerDeliveryGuard(job,{projectRoot:root,onInspection:sample=>samples.push(sample)});
 assert.equal(await guard(),undefined);
 assert.equal(await guard({passive:true}),undefined);
 assert.equal(job.deliveryReceipt,undefined);
 assert.deepEqual(samples,[]);
});
test('an unchanged directory is no longer a completion gate',async t=>{
 const root=await fixture(t);await mkdir(path.join(root,'assets'));await writeFile(path.join(root,'assets','large.txt'),'original');
 const job={workerPath:root,deliverables:[{path:'assets',mode:'update'}]};
 job.deliveryBaseline=[{path:'assets',exists:true,fingerprint:'old-saved-baseline'}];
 assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
 assert.equal(job.deliveryReceipt,undefined);
});
test('retained verification commands are not run again by default',async t=>{
 const root=await fixture(t),job={workerPath:root,verificationCommands:[{id:'old',command:'echo duplicated > duplicated.txt'}]};
 assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
 await assert.rejects(readFile(path.join(root,'duplicated.txt')),{code:'ENOENT'});
 assert.equal(job.verificationReceipt,undefined);
});
test('an explicitly submitted check runs without fingerprinting inputs or outputs',async t=>{
 const root=await fixture(t),job={workerPath:root,inputPaths:['missing-input'],deliverables:[{path:'missing-output',mode:'update'}]};
 const guard=createWorkerDeliveryGuard(job,{projectRoot:root});
 assert.equal(await guard({structuredOutput:JSON.stringify({verificationCommands:[{id:'explicit',command:'echo checked > checked.txt'}]})}),undefined);
 assert.equal(await readFile(path.join(root,'checked.txt'),'utf8'),'checked\n');
 assert.equal(job.verificationReceipt[0].exitCode,0);
 assert.equal(job.verificationBasis,undefined);
});

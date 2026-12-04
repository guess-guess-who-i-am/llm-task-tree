import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {verificationEvidenceFingerprint,coordinationVerificationReceipts,mergeVerificationReceipts} from './review-verification-evidence.js';

test('only command outcomes and real output content add verification progress',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-verification-progress-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const a=path.join(root,'a.stdout'),b=path.join(root,'b.stdout');
 await writeFile(a,'actual pass');await writeFile(b,'actual pass');
 const receipt={id:'first',command:'node --test report.test.js',cwd:'/worker/one',workspaceKind:'execution',ok:true,exitCode:0,running:false,stdoutPath:a,startedAt:'first'};
 const key=await verificationEvidenceFingerprint([receipt]);
 assert.notEqual(key,await verificationEvidenceFingerprint([]));
 assert.equal(key,await verificationEvidenceFingerprint([{...receipt,id:'second',cwd:'/worker/two',stdoutPath:b,startedAt:'second'}]));
 assert.equal(key,await verificationEvidenceFingerprint([receipt,receipt]),'duplicate receipts are not progress');
 await writeFile(b,'actual failure');
 assert.notEqual(key,await verificationEvidenceFingerprint([{...receipt,stdoutPath:b,ok:false,exitCode:1}]));
 assert.notEqual(key,await verificationEvidenceFingerprint([{...receipt,command:'different actual check'}]));
});

test('nested verification evidence is independent of an empty delivery narration',()=>{
 const receipt={command:'node --test',ok:true,exitCode:0};
 assert.deepEqual(coordinationVerificationReceipts({jobs:[{output:'',verificationReceipt:[receipt]},{output:'done'}]}),[receipt]);
});

test('initial execution and later evidence recovery receipts are handed to the final checker',()=>{
 const original={command:'node public-test',exitCode:0},recovered={command:'node integration-test',exitCode:0};
 assert.deepEqual(coordinationVerificationReceipts({initialReceipt:{verificationReceipt:[original]},jobs:[{verificationReceipt:[recovered]}]}),[original,recovered]);
});

test('evidence recovery retains independent checks and replaces the rerun outcome for its owner',()=>{
 const old={command:'node check-a',workspaceKind:'execution',exitCode:1};
 const retained={command:'node check-b',workspaceKind:'execution',exitCode:0};
 const fixed={...old,exitCode:0};
 assert.deepEqual(mergeVerificationReceipts([old,retained],[fixed]),[fixed,retained]);
 assert.deepEqual(mergeVerificationReceipts(undefined,[fixed]),[fixed]);
});

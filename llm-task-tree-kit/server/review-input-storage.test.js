import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm,lstat,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {captureReviewInputs,materializeReviewInputs,deduplicateReviewInputStorage} from './review-input-materials.js';

test('an unfinished snapshot does not stop deduplication of complete snapshots or lose its bytes',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-input-incomplete-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const store=path.join(root,'store'),source=path.join(root,'source');await mkdir(source);await writeFile(path.join(source,'fixture.txt'),'same bytes');
 const incomplete=path.join(store,'00000000-0000-4000-8000-000000000000','blobs');await mkdir(incomplete,{recursive:true});
 await writeFile(path.join(incomplete,'unfinished'),'unique in-progress bytes');
 const receipt=await captureReviewInputs({sourceRoot:source,snapshotRoot:store,paths:['fixture.txt']});
 const sha=JSON.parse(await readFile(receipt.manifestPath,'utf8')).files[0].sha256;
 const blob=path.join(receipt.snapshotRoot,'blobs',sha);await rm(blob);await writeFile(blob,'same bytes');
 const result=await deduplicateReviewInputStorage(store);
 assert.equal(result.deduplicatedBlobs,1);
 assert.equal((await lstat(blob)).ino,(await lstat(path.join(store,'.blobs',sha))).ino);
 assert.equal(await readFile(path.join(incomplete,'unfinished'),'utf8'),'unique in-progress bytes');
});

test('review input captures reuse one canonical blob and keep both snapshot receipts',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-input-dedupe-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),store=path.join(root,'store'),candidate=path.join(root,'candidate');
 await mkdir(source);await mkdir(candidate);await writeFile(path.join(source,'fixture.txt'),'same bytes');
 const first=await captureReviewInputs({sourceRoot:source,snapshotRoot:store,paths:['fixture.txt']});
 const second=await captureReviewInputs({sourceRoot:source,snapshotRoot:store,paths:['fixture.txt']});
 const sha=JSON.parse(await readFile(first.manifestPath,'utf8')).files[0].sha256;
 const a=await lstat(path.join(first.snapshotRoot,'blobs',sha));
 const b=await lstat(path.join(second.snapshotRoot,'blobs',sha));
 const canonical=await lstat(path.join(store,'.blobs',sha));
 assert.equal(a.ino,b.ino);assert.equal(a.ino,canonical.ino);
 await materializeReviewInputs({candidatePath:candidate,receipts:[first]});
 const result=await deduplicateReviewInputStorage(store);
 assert.equal(result.deduplicatedBlobs,0);
 await assert.doesNotReject(lstat(second.snapshotRoot));
 await assert.doesNotReject(lstat(path.join(store,'.blobs',sha)));
});

test('old independent snapshots become hard links without losing manifests or inputs',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-input-old-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),store=path.join(root,'store'),candidate=path.join(root,'candidate');
 await mkdir(source);await mkdir(candidate);await writeFile(path.join(source,'fixture.txt'),'same bytes');
 const first=await captureReviewInputs({sourceRoot:source,snapshotRoot:store,paths:['fixture.txt']});
 const second=await captureReviewInputs({sourceRoot:source,snapshotRoot:store,paths:['fixture.txt']});
 const sha=JSON.parse(await readFile(first.manifestPath,'utf8')).files[0].sha256;
 const secondBlob=path.join(second.snapshotRoot,'blobs',sha);await rm(secondBlob);await writeFile(secondBlob,'same bytes');
 const before=await lstat(secondBlob);assert.notEqual(before.ino,(await lstat(path.join(store,'.blobs',sha))).ino);
 const result=await deduplicateReviewInputStorage(store);assert.equal(result.deduplicatedBlobs,1);
 assert.equal((await lstat(secondBlob)).ino,(await lstat(path.join(store,'.blobs',sha))).ino);
 await materializeReviewInputs({candidatePath:candidate,receipts:[second]});
 assert.equal(await readFile(path.join(candidate,'fixture.txt'),'utf8'),'same bytes');
});

test('idle collection removes only canonical blobs with no snapshot link',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-input-unlinked-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),store=path.join(root,'store');await mkdir(source);await writeFile(path.join(source,'fixture.txt'),'retained');
 const receipt=await captureReviewInputs({sourceRoot:source,snapshotRoot:store,paths:['fixture.txt']});
 const manifest=JSON.parse(await readFile(receipt.manifestPath,'utf8')),blob=path.join(store,'.blobs',manifest.files[0].sha256);
 await rm(receipt.snapshotRoot,{recursive:true});
 assert.equal((await deduplicateReviewInputStorage(store)).removedUnreferencedBlobs,1);
 await assert.rejects(lstat(blob),{code:'ENOENT'});
});

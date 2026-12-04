import test from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,lstat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {deduplicateSharedAssets} from './workspace-asset-sharing.js';

test('a group larger than the slice budget completes across process restarts without starving later groups',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-resume-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const directory=path.join(root,'state'),input=path.join(root,'input');await mkdir(input);
 for(const [name,size,byte] of [['a.pdf',8192,1],['b.pdf',8192,1],['c.png',12288,2],['d.png',12288,2]])await writeFile(path.join(input,name),Buffer.alloc(size,byte));
 const {maintainSharedAssets}=await import('./workspace-asset-sharing.js');
 let shared=0,complete=false;
 for(let round=0;round<10;round++){
  const result=await maintainSharedAssets([input],{directory,maxHashBytes:8192});
  assert.notEqual(result.skipped,'recent','unfinished slices must resume immediately');
  shared+=result.deduplicatedFiles||0;
  if(result.deferredBytes===0){complete=true;break;}
 }
 assert.ok(complete,'all groups must finish in bounded slices');assert.equal(shared,2);
 assert.equal((await maintainSharedAssets([input],{directory,maxHashBytes:8192})).skipped,'recent');
 await writeFile(path.join(input,'b.pdf'),Buffer.alloc(8192,9));
 const next=await maintainSharedAssets([input],{directory,now:Date.now()+25*3600000,maxHashBytes:8192});
 assert.ok(next.hashedFiles>=1,'changed inputs invalidate old hashes');
 assert.equal((await readFile(path.join(input,'a.pdf')))[0],1);
 assert.equal((await readFile(path.join(input,'b.pdf')))[0],9);
});

test('interrupted slice saves completed fingerprints but never a successful daily completion',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'asset-interrupt-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const {maintainSharedAssets}=await import('./workspace-asset-sharing.js');
 await assert.rejects(maintainSharedAssets([],{directory,scan:async(roots,{progress})=>{
  progress.cursor='completed-file';throw Error('interrupted');
 }}),/interrupted/);
 const state=JSON.parse(await readFile(path.join(directory,'scan.json'),'utf8'));
 assert.equal(state.complete,false);assert.equal(state.progress.cursor,'completed-file');
 let resumed=false;
 await maintainSharedAssets([],{directory,scan:async(roots,{progress})=>{resumed=progress.cursor==='completed-file';return {deferredBytes:0};}});
 assert.ok(resumed);
});

test('a single oversized file resumes by chunks with bounded hashing after an actual process restart',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-chunks-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const input=path.join(root,'input'),directory=path.join(root,'state');await mkdir(input);
 const payload=Buffer.alloc(3*1024**2+37,6);await writeFile(path.join(input,'a.pdf'),payload);await writeFile(path.join(input,'b.pdf'),payload);
 const program=`import {maintainSharedAssets} from ${JSON.stringify(new URL('./workspace-asset-sharing.js',import.meta.url).href)};console.log(JSON.stringify(await maintainSharedAssets(${JSON.stringify([input])},{directory:${JSON.stringify(directory)},maxHashBytes:1024**2})));`;
 let shared=0,done=false;
 for(let round=0;round<12;round++){
  const child=spawn(process.execPath,['--input-type=module','-e',program],{stdio:['ignore','pipe','pipe']});let output='',error='';
  child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>error+=data);
  const [code]=await once(child,'close');assert.equal(code,0,error);
  const result=JSON.parse(output);assert.ok(result.hashedBytes<=1024**2,'each slice must hash at most one MiB');shared+=result.deduplicatedFiles||0;
  if(result.deferredBytes===0){done=true;break;}
 }
 assert.ok(done);assert.equal(shared,1);assert.deepEqual(await readFile(path.join(input,'b.pdf')),payload);
});

test('changing a partly fingerprinted file discards its old chunk chain',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-partial-change-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const input=path.join(root,'input'),directory=path.join(root,'state');await mkdir(input);
 const size=2*1024**2;for(const name of ['a.pdf','b.pdf'])await writeFile(path.join(input,name),Buffer.alloc(size,1));
 const {maintainSharedAssets}=await import('./workspace-asset-sharing.js');
 await maintainSharedAssets([input],{directory,maxHashBytes:1024**2});
 await writeFile(path.join(input,'a.pdf'),Buffer.alloc(size,2));let shared=0,complete=false;
 for(let round=0;round<8;round++){const result=await maintainSharedAssets([input],{directory,maxHashBytes:1024**2});shared+=result.deduplicatedFiles||0;if(!result.deferredBytes){complete=true;break;}}
 assert.ok(complete);assert.equal(shared,0);assert.equal((await readFile(path.join(input,'a.pdf')))[0],2);assert.equal((await readFile(path.join(input,'b.pdf')))[0],1);
});

test('small static assets and package content caches share bytes while mutable stores remain separate',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-small-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const name of ['a.pdf','b.png','.npm/_cacache/content-v2/sha512/aa/bb/content','.cache/uv/archive-v0/pkg/data.bin']){
  const file=path.join(root,name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,Buffer.alloc(8192,5));
 }
 await writeFile(path.join(root,'active.sqlite'),Buffer.alloc(8192,5));
 const result=await deduplicateSharedAssets([root]);assert.equal(result.checkedFiles,4);assert.equal(result.deduplicatedFiles,3);
 const {sharedAssetRoots}=await import('./workspace-asset-sharing.js');
 const roots=sharedAssetRoots(['/project'],{home:'/user',environment:{},platform:'darwin'});
 for(const expected of ['/project','/user/.cache/uv','/user/.npm/_cacache/content-v2','/user/Library/Caches/pip','/user/.cache/huggingface/hub'])assert.ok(roots.includes(expected),expected);
});

test('registered project assets with identical video/model bytes share APFS blocks while paths stay independently writable',async t=>{
 if(!['darwin','linux'].includes(process.platform)){t.skip('filesystem sharing is unsupported');return;}
 const a=await mkdtemp(path.join(os.tmpdir(),'asset-sharing-a-')),b=await mkdtemp(path.join(os.tmpdir(),'asset-sharing-b-'));
 t.after(()=>Promise.all([rm(a,{recursive:true,force:true}),rm(b,{recursive:true,force:true})]));
 const video=Buffer.alloc(6*1024*1024,7),model=Buffer.alloc(17*1024*1024,9),different=Buffer.alloc(video.length,8);
 const sourceVideo=path.join(a,'source.mp4'),duplicateVideo=path.join(b,'copy.webm'),uniqueVideo=path.join(b,'unique.mp4');
 const sourceModel=path.join(a,'.cache/hub/models--x/blobs/model.bin'),duplicateModel=path.join(b,'.runtime/hub/models--x/blobs/model.bin');
 await mkdir(path.dirname(sourceModel),{recursive:true});await mkdir(path.dirname(duplicateModel),{recursive:true});
 await writeFile(sourceVideo,video);await writeFile(duplicateVideo,video);await writeFile(uniqueVideo,different);await writeFile(sourceModel,model);await writeFile(duplicateModel,model);
 const ignored=path.join(b,'备用/IDE分支/工作区/contexts/should-not-scan.mp4');await mkdir(path.dirname(ignored),{recursive:true});await writeFile(ignored,video);
 const linked=path.join(b,'linked.mp4');await symlink(sourceVideo,linked);
 const result=await deduplicateSharedAssets([a,b]);
 assert.equal(result.deduplicatedFiles,2,JSON.stringify(result));
 assert.deepEqual(await readFile(duplicateVideo),video);assert.deepEqual(await readFile(uniqueVideo),different);assert.deepEqual(await readFile(duplicateModel),model);
 assert.ok((await lstat(linked)).isSymbolicLink());assert.ok((await lstat(ignored)).isFile());
 const one=await lstat(sourceVideo,{bigint:true}),two=await lstat(duplicateVideo,{bigint:true});assert.notEqual(one.ino,two.ino,'paths remain independently writable');
 await writeFile(duplicateVideo,Buffer.from('independent change'));assert.equal((await readFile(sourceVideo)).length,video.length);
});


test('host maintenance shares one persisted daily scan across project processes and releases its OS lock after failure',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'asset-maintenance-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const {maintainSharedAssets}=await import('./workspace-asset-sharing.js');
 assert.equal(typeof maintainSharedAssets,'function');
 let calls=0,enter,finish;const entered=new Promise(r=>enter=r),blocked=new Promise(r=>finish=r);
 const scan=async()=>{calls++;enter();await blocked;return {deduplicatedFiles:2,sharedFileBytes:10};};
 const first=maintainSharedAssets([],{directory,scan});await entered;
 const contending=await maintainSharedAssets([],{directory,scan});assert.equal(contending.skipped,'locked');
 finish();assert.equal((await first).deduplicatedFiles,2);
 assert.equal((await maintainSharedAssets([],{directory,scan})).skipped,'recent');assert.equal(calls,1);
 // A failed/aborted scan must not stamp success or keep its lease forever.
 const future=Date.now()+25*60*60*1000;
 await assert.rejects(maintainSharedAssets([],{directory,now:future,scan:async()=>{throw Error('interrupted');}}),/interrupted/);
 assert.equal((await maintainSharedAssets([],{directory,now:future,scan:async()=>({deduplicatedFiles:1})})).deduplicatedFiles,1);
});

test('asset discovery tolerates a vanished file, skips symlinked inputs and exposes deferred hashing',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'asset-budget-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const video=Buffer.alloc(6*1024*1024,4);
 await writeFile(path.join(directory,'a.mp4'),video);await writeFile(path.join(directory,'b.mp4'),video);
 const result=await deduplicateSharedAssets([directory,directory+'/missing'],{maxHashBytes:0});
 assert.equal(result.checkedFiles,2);assert.equal(result.deduplicatedFiles,0);assert.equal(result.deferredBytes,video.length*2);
 const controller=new AbortController();controller.abort();
 await assert.rejects(deduplicateSharedAssets([directory],{signal:controller.signal}),{name:'AbortError'});
});


test('a killed project leaves no stale host lock, and cancelled scans cannot stamp success',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'asset-crash-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const {maintainSharedAssets}=await import('./workspace-asset-sharing.js');
 const child=spawn(process.execPath,['--input-type=module','-e',`import {maintainSharedAssets} from ${JSON.stringify(new URL('./workspace-asset-sharing.js',import.meta.url).href)};await maintainSharedAssets([],{directory:${JSON.stringify(directory)},scan:async()=>{console.log('entered');await new Promise(()=>{});}});`],{stdio:['ignore','pipe','pipe']});
 t.after(()=>child.kill('SIGKILL'));
 await once(child.stdout,'data');const ended=once(child,'exit');child.kill('SIGKILL');await ended;
 assert.equal((await maintainSharedAssets([],{directory,scan:async()=>({deduplicatedFiles:1})})).deduplicatedFiles,1);
 const controller=new AbortController();
 await assert.rejects(maintainSharedAssets([],{directory,now:Date.now()+25*60*60*1000,signal:controller.signal,scan:async()=>{controller.abort();controller.signal.throwIfAborted();}}),{name:'AbortError'});
 // Cancellation released the kernel lock, so the next project can retry.
 assert.equal((await maintainSharedAssets([],{directory,now:Date.now()+25*60*60*1000,scan:async()=>({deduplicatedFiles:2})})).deduplicatedFiles,2);
});


test('shared storage includes documents images audio archives and datasets, not only videos and models',async t=>{
 const a=await mkdtemp(path.join(os.tmpdir(),'asset-types-a-')),b=await mkdtemp(path.join(os.tmpdir(),'asset-types-b-'));
 t.after(()=>Promise.all([rm(a,{recursive:true,force:true}),rm(b,{recursive:true,force:true})]));
 const payload=Buffer.alloc(1024*1024+3,12);
 for(const ext of ['pdf','png','mp3','zip','parquet']){
  await writeFile(path.join(a,'original.'+ext),payload);await writeFile(path.join(b,'copy.'+ext),payload);
 }
 // Mutable stores are not immutable assets even when their bytes match.
 for(const root of [a,b])await writeFile(path.join(root,'active.sqlite'),payload);
 const inode=(await lstat(path.join(b,'active.sqlite'),{bigint:true})).ino;
 const result=await deduplicateSharedAssets([a,b]);
 assert.equal(result.checkedFiles,10);assert.equal(result.deduplicatedFiles,9,JSON.stringify(result));
 for(const ext of ['pdf','png','mp3','zip','parquet'])assert.deepEqual(await readFile(path.join(b,'copy.'+ext)),payload);
 assert.equal((await lstat(path.join(b,'active.sqlite'),{bigint:true})).ino,inode);
});


test('discovery resumes without re-enumerating directories and a new daily cycle finds new files',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-inventory-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const input=path.join(root,'input'),directory=path.join(root,'state');await mkdir(input);
 for(let i=0;i<20;i++){const dir=path.join(input,String(i));await mkdir(dir);await writeFile(path.join(dir,'asset.pdf'),Buffer.alloc(8192,i));}
 const {maintainSharedAssets}=await import('./workspace-asset-sharing.js');
 let directories=0,finished=false,rounds=0;
 for(;rounds<60;rounds++){
  const result=await maintainSharedAssets([input],{directory,maxScanEntries:3,maxHashBytes:8192});
  assert.ok(result.scannedEntries<=3,'directory and file work must be sliced');directories+=result.scannedDirectories;
  if(!result.deferredDiscovery&&!result.deferredBytes&&!result.deferredPairs){finished=true;break;}
 }
 assert.ok(finished);assert.equal(directories,21,'each directory is enumerated only once across resumes');
 for(const name of ['new-a.png','new-b.png'])await writeFile(path.join(input,name),Buffer.alloc(12345,91));
 const next=await maintainSharedAssets([input],{directory,now:Date.now()+25*3600000});
 assert.equal(next.checkedFiles,22,'new cycle must rebuild inventory');assert.equal(next.deduplicatedFiles,1);
});

test('hash-only resumes reuse inventory and completed native comparisons are not repeated',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-native-resume-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const [name,size,byte] of [['a.pdf',8192,1],['b.pdf',8192,1],['c.png',12288,2],['d.png',12288,2]])await writeFile(path.join(root,name),Buffer.alloc(size,byte));
 const progress={hashes:{}};let shared=0,comparisons=0,done=false;
 for(let round=0;round<10;round++){
  const result=await deduplicateSharedAssets([root],{progress,maxHashBytes:8192,maxNativeBytes:16384});
  if(round>0)assert.equal(result.scannedDirectories,0,'hash resumes must not walk directories');
  shared+=result.deduplicatedFiles;comparisons+=result.nativePairs;
  if(!result.deferredBytes&&!result.deferredPairs){done=true;break;}
 }
 assert.ok(done);assert.equal(shared,2);assert.equal(comparisons,2);
});

test('a removed pending file does not leave inventory perpetually deferred',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-removed-resume-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const name of ['a.pdf','b.pdf'])await writeFile(path.join(root,name),Buffer.alloc(2*1024**2,1));
 const progress={hashes:{}};await deduplicateSharedAssets([root],{progress,maxHashBytes:1024**2});await rm(path.join(root,'b.pdf'));
 let done=false;
 for(let i=0;i<5;i++){const r=await deduplicateSharedAssets([root],{progress,maxHashBytes:1024**2});if(!r.deferredBytes&&!r.deferredPairs){done=true;break;}}
 assert.ok(done,'vanished file must be discarded');
});


test('a new cycle reuses unchanged fingerprints and discovers fresh duplicates',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-daily-reuse-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const input=path.join(root,'input'),directory=path.join(root,'state');await mkdir(input);
 for(const name of ['a.pdf','b.pdf'])await writeFile(path.join(input,name),Buffer.alloc(8192,3));
 const {maintainSharedAssets}=await import('./workspace-asset-sharing.js');
 const first=await maintainSharedAssets([input],{directory});assert.equal(first.deduplicatedFiles,1);
 const next=await maintainSharedAssets([input],{directory,now:Date.now()+25*3600000});
 assert.equal(next.hashedBytes,0,'unchanged files must not be rehashed each day');assert.equal(next.nativePairs,0);
});

test('directory discovery yields to foreground cancellation and resumes its saved queue',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-discovery-abort-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(let i=0;i<120;i++)await mkdir(path.join(root,String(i)));
 const progress={hashes:{}},controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),5);
 await assert.rejects(deduplicateSharedAssets([root],{progress,signal:controller.signal,maxScanEntries:10000}),{name:'AbortError'});clearTimeout(timer);
 const result=await deduplicateSharedAssets([root],{progress,maxScanEntries:10000});
 assert.equal(result.deferredDiscovery,false);assert.ok(result.scannedDirectories<121,'completed directory work survives cancellation');
});

test('native comparisons are byte-sliced and deferred pairs resume without rehashing',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'asset-native-budget-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const [name,size,byte] of [['a.pdf',8192,1],['b.pdf',8192,1],['c.png',12288,2],['d.png',12288,2]])await writeFile(path.join(root,name),Buffer.alloc(size,byte));
 const progress={hashes:{}};
 const first=await deduplicateSharedAssets([root],{progress,maxNativeBytes:16384});
 assert.equal(first.nativePairs,1);assert.equal(first.deferredPairs,1);assert.equal(first.deferredBytes,0);
 const next=await deduplicateSharedAssets([root],{progress,maxNativeBytes:16384});
 assert.equal(next.hashedBytes,0);assert.equal(next.nativePairs,1);assert.equal(next.deferredPairs,0);
 assert.equal(first.deduplicatedFiles+next.deduplicatedFiles,2);
});

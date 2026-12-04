import assert from 'node:assert/strict';
import {lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {shareWorkspaceFiles} from './workspace-reflink.js';

const rootDir=process.env.TASK_TREE_TEST_REFLINK_ROOT;

test('Linux shares old multi-range copies in place, including a nonaligned tail, without changing branch content or metadata',
 {skip:process.platform!=='linux'||!rootDir},async t=>{
 const root=await mkdtemp(path.join(rootDir,'ide-linux-share-test-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),target=path.join(root,'target');
 await mkdir(source);await mkdir(target);
 const size=17*1024*1024+137;
 const original=Buffer.alloc(size,7);
 for(const dir of [source,target]){
  await writeFile(path.join(dir,'large.bin'),original,{mode:0o640});
  await writeFile(path.join(dir,'different.bin'),Buffer.alloc(65536,dir===source?1:2));
  await writeFile(path.join(dir,'.env'),Buffer.alloc(65536,3));
 }
 await symlink(path.join(source,'different.bin'),path.join(target,'link.bin'));
 const file=path.join(target,'large.bin'),before=await lstat(file,{bigint:true}),cache=new Map();
 const options={sourceRoot:source,workspacePath:target,cache};
 const result=await shareWorkspaceFiles(options);
 assert.equal(result.reason,undefined,JSON.stringify(result));
 assert.equal(result.deduplicatedFiles,1);
 const blockSize=4096;
 assert.ok(result.sharedFileBytes>=size-blockSize&&result.sharedFileBytes<=size,JSON.stringify(result));
 const after=await lstat(file,{bigint:true});
 for(const field of ['ino','mode','uid','gid','mtimeNs','size'])assert.equal(after[field],before[field],field);
 assert.deepEqual(await readFile(file),original);
 assert.equal((await readFile(path.join(target,'different.bin')))[0],2);
 assert.equal((await lstat(path.join(target,'link.bin'))).isSymbolicLink(),true);
 assert.equal((await shareWorkspaceFiles(options)).checkedFiles,0);
 await writeFile(file,'independent');
 assert.deepEqual(await readFile(path.join(source,'large.bin')),original);
});

test('Linux without extent sharing keeps the original files and reports unsupported',
 {skip:process.platform!=='linux'||!process.env.TASK_TREE_TEST_NO_REFLINK_ROOT},async t=>{
 const root=await mkdtemp(path.join(process.env.TASK_TREE_TEST_NO_REFLINK_ROOT,'ide-no-share-test-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),target=path.join(root,'target');
 await mkdir(source);await mkdir(target);
 const asset=Buffer.alloc(131072,8);
 await writeFile(path.join(source,'asset'),asset);
 const file=path.join(target,'asset');await writeFile(file,asset);
 const before=await lstat(file);
 const result=await shareWorkspaceFiles({sourceRoot:source,workspacePath:target});
 assert.equal(result.reason,'reflink-unsupported');
 assert.equal(result.sharedFileBytes,0);
 assert.equal((await lstat(file)).ino,before.ino);
 assert.deepEqual(await readFile(file),asset);
});

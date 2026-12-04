import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readdir,rm,symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {retainLatestBackup} from './backup-retention.js';
import {putFlowStep} from './flow-step.js';
test('retains exactly one previous version and preserves metadata, unrelated files and subtrees',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'single-backup-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const name of ['old.md','new.md','_current.md','receipt.json'])await writeFile(path.join(root,name),name);
 await mkdir(path.join(root,'trees'));await writeFile(path.join(root,'trees','independent.md'),'independent');
 assert.equal((await retainLatestBackup(root,{keepName:'new.md'})).removed,1);
 assert.deepEqual((await readdir(root)).sort(),['_current.md','new.md','receipt.json','trees']);
 await symlink(root,root+'-link');t.after(()=>rm(root+'-link',{force:true}));
 await assert.rejects(retainLatestBackup(root+'-link'));
});
test('repeated step saves retain one previous audit pack',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'step-single-backup-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(let i=0;i<4;i++)await putFlowStep({scriptsDir:root,nodeId:'ROOT',step:{title:String(i)}});
 assert.equal((await readdir(path.join(root,'steps/ROOT/runs'))).length,1);
});

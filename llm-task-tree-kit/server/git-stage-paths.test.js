import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm,symlink,chmod} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {gitCommand} from './parallel-worktree.js';
import {stageExactPaths} from './git-stage-paths.js';

test('exact staging matches native add for filters, literal names, deletion, symlinks, modes and file-directory replacement',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'exact-stage-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await gitCommand(root,['init','-q']);
 for(const f of ['removed.txt','becomes-directory','old/sub.txt']){
  await mkdir(path.dirname(path.join(root,f)),{recursive:true});await writeFile(path.join(root,f),'before');
 }
 await gitCommand(root,['add','.']);
 await gitCommand(root,['-c','user.name=Test','-c','user.email=t@local','commit','-qm','before']);
 await rm(path.join(root,'removed.txt'));await rm(path.join(root,'becomes-directory'));
 await mkdir(path.join(root,'becomes-directory'));await writeFile(path.join(root,'becomes-directory/new.txt'),'nested');
 await rm(path.join(root,'old'),{recursive:true});await writeFile(path.join(root,'old'),'file replacement');
 const files=['removed.txt','becomes-directory','becomes-directory/new.txt','old/sub.txt','old',':(glob)*','line\nbreak.txt','-dash','.gitattributes','normalize.txt','executable.sh','link','nested-repo'];
 for(const file of [':(glob)*','line\nbreak.txt','-dash'])await writeFile(path.join(root,file),'literal');
 await writeFile(path.join(root,'.gitattributes'),'normalize.txt text eol=lf\n');
 await writeFile(path.join(root,'normalize.txt'),'a\r\nb\r\n');
 await writeFile(path.join(root,'executable.sh'),'#!/bin/sh\n');await chmod(path.join(root,'executable.sh'),0o755);
 await symlink('normalize.txt',path.join(root,'link'));
 await mkdir(path.join(root,'nested-repo'));await gitCommand(path.join(root,'nested-repo'),['init','-q']);
 await gitCommand(path.join(root,'nested-repo'),['-c','user.name=Test','-c','user.email=t@local','commit','--allow-empty','-qm','nested']);
 await writeFile(path.join(root,'unlisted.txt'),'never stage me');
 const trees=[];
 for(const native of [true,false]){
  const env={GIT_INDEX_FILE:path.join(root,'.git',native?'native.index':'exact.index')};
  await gitCommand(root,['read-tree','HEAD'],{env});
  if(native)await gitCommand(root,['--literal-pathspecs','add','-f','-A','--pathspec-from-file=-','--pathspec-file-nul'],{env,input:files.join('\0')+'\0'});
  else await stageExactPaths(gitCommand,root,files,env);
  trees.push(await gitCommand(root,['write-tree'],{env}));
  assert.equal(await gitCommand(root,['show',':normalize.txt'],{env}),'a\nb\n');
  await assert.rejects(gitCommand(root,['show',':unlisted.txt'],{env}));
 }
 assert.equal(trees[1],trees[0]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand,projectChanges} from './parallel-worktree.js';

test('live snapshot starts independent tracked, untracked and ignored inventories together',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'snapshot-read-overlap-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await gitCommand(root,['init','-q']);await writeFile(path.join(root,'input.txt'),'input');await gitCommand(root,['add','.']);
 await gitCommand(root,['-c','user.name=Test','-c','user.email=t@local','commit','-qm','base']);
 const bin=path.join(root,'.git','shim');await mkdir(bin);const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
 const native=execFileSync('which',['git'],{encoding:'utf8'}).trim();
 await writeFile(path.join(bin,'git'),`#!/bin/sh
kind=''
if test "$1" = diff-index; then kind=tracked; fi
if test "$1" = ls-files && test "$2" = --others; then
 case " $* " in *" --ignored "*) kind=ignored;; *) kind=untracked;; esac
fi
if test -n "$kind"; then
 test "$GIT_OPTIONAL_LOCKS" = 0 || exit 73
 touch ${quote(bin)}/$kind
 count=0
 while ! test -f ${quote(bin+'/tracked')} || ! test -f ${quote(bin+'/untracked')} || ! test -f ${quote(bin+'/ignored')}; do
  count=$((count+1)); test "$count" -lt 150 || exit 74
  sleep 0.01
 done
fi
exec ${quote(native)} "$@"
`);await chmod(path.join(bin,'git'),0o755);
 const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;
 try{
  const state=await createGitWorkspaceManager({projectRoot:root}).prepare('parallel-inventory',{materialize:false});
  assert.equal(await gitCommand(root,['show',state.snapshotCommit+':input.txt']),'input');
 }finally{process.env.PATH=previous;}
});

test('snapshot filters reserved runtime paths inside Git while retaining the exact product path set',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'snapshot-pathspec-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const files=['.local/cache.js','备用/IDE分支/old.txt','.codex/skills/debug/.runtime/cache.txt','.agents/skills/research/.runtime/cache.txt','feature/node_modules/cache.txt','nested/.venv/lib/pkg.py',
  '.task-tree-runs/review-inputs/source.txt','feature/.local/legal.txt','备用/IDE分支说明.txt','.codex/skills/debug/method.md','odd [a]*.txt','deleted.txt'];
 await gitCommand(root,['init','-q']);
 for(const file of files){await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),'base');}
 await gitCommand(root,['add','--all']);await gitCommand(root,['-c','user.name=Test','-c','user.email=t@local','commit','-qm','base']);
 for(const file of files)await writeFile(path.join(root,file),'changed');await rm(path.join(root,'deleted.txt'));
 const before=projectChanges((await gitCommand(root,['diff-index','--no-renames','--name-only','-z','HEAD','--'])).split('\0').filter(Boolean)).sort();
 // Capture the actual native inventory request, not a reimplementation of it.
 const bin=path.join(root,'.git','shim');await mkdir(bin);const log=path.join(root,'.git','invocations');
 const git=execFileSync('which',['git'],{encoding:'utf8'}).trim();const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(path.join(bin,'git'),`#!/bin/sh\nif test "$1" = diff-index; then printf '%s\\n' "$@" >> ${quote(log)}; fi\nexec ${quote(git)} "$@"\n`);await chmod(path.join(bin,'git'),0o755);
 const originalPath=process.env.PATH;process.env.PATH=bin+path.delimiter+originalPath;t.after(()=>{process.env.PATH=originalPath;});
 const snapshot=await createGitWorkspaceManager({projectRoot:root}).prepare('native-filter',{materialize:false});
 const invocation=await readFile(log,'utf8');assert.match(invocation,/:\(top,exclude,literal\)备用\/IDE分支/,'Git must prune known nonproducts before stat scanning');
 const productDiff=(await gitCommand(root,['diff-tree','--no-commit-id','--no-renames','--name-only','-r','-z',snapshot.baseCommit,snapshot.snapshotCommit])).split('\0').filter(Boolean);
 assert.deepEqual(projectChanges(productDiff).sort(),before);
 assert.equal(await gitCommand(root,['show',`${snapshot.snapshotCommit}:odd [a]*.txt`]),'changed');
});

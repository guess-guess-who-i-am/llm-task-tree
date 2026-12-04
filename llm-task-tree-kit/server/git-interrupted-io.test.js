import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,chmod,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {gitCommand,gitCommandToFile} from './parallel-worktree.js';
import {recoveryDecision} from './execution-coordination.js';

const interrupted='error: unable to open loose object 6130d106ec1a6e2ee2bf9d1cfffd504b8c314523: Interrupted system call\nfatal: unable to read tree (6130d106ec1a6e2ee2bf9d1cfffd504b8c314523)';
async function fixture(t,{failures=1,command='read-tree',diagnostic=interrupted}={}) {
  const root=await mkdtemp(path.join(os.tmpdir(),'git-interrupted-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const bin=path.join(root,'bin');await mkdir(bin);
  const countFile=path.join(root,'attempts');
  // Intercept one command boundary, then delegate to actual Git/object/index IO.
  await writeFile(path.join(bin,'git'),`#!/bin/sh
if [ "$1" = "$GIT_TEST_COMMAND" ]; then
  n=0
  if [ -f "$GIT_TEST_COUNT" ]; then n=$(cat "$GIT_TEST_COUNT"); fi
  n=$((n + 1))
  printf '%s' "$n" > "$GIT_TEST_COUNT"
  if [ "$n" -le "$GIT_TEST_FAILURES" ]; then
    printf '%s\\n' "$GIT_TEST_DIAGNOSTIC" >&2
    exit 128
  fi
fi
exec /usr/bin/git "$@"
`);
  await chmod(path.join(bin,'git'),0o755);
  await gitCommand(root,['init','-q']);
  await writeFile(path.join(root,'product.txt'),'baseline\n');
  await gitCommand(root,['add','product.txt']);
  await gitCommand(root,['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','baseline']);
  const commit=(await gitCommand(root,['rev-parse','HEAD'])).trim();
  const env={PATH:bin+path.delimiter+process.env.PATH,GIT_TEST_COUNT:countFile,
    GIT_TEST_FAILURES:String(failures),GIT_TEST_COMMAND:command,GIT_TEST_DIAGNOSTIC:diagnostic};
  return {root,commit,env,count:async()=>Number(await readFile(countFile,'utf8'))};
}

test('fixed-tree index construction recovers interrupted object reads without altering working files',async t=>{
  const f=await fixture(t,{failures:2});
  const index=path.join(f.root,'private.index');
  const env={...f.env,GIT_INDEX_FILE:index};
  await writeFile(path.join(f.root,'product.txt'),'uncommitted user edits\n');
  const timings=[];
  await gitCommand(f.root,['read-tree',f.commit],{env,onTiming:row=>timings.push(row)});
  assert.equal(await f.count(),3);
  assert.equal((await gitCommand(f.root,['write-tree'],{env})).trim(),
    (await gitCommand(f.root,['rev-parse',`${f.commit}^{tree}`])).trim());
  assert.equal(await readFile(path.join(f.root,'product.txt'),'utf8'),'uncommitted user edits\n');
  assert.equal(timings.length,1);
  assert.equal(timings[0].attempts,3);
  assert.equal(timings[0].failed,false);
});

test('persistent interruption stops with a recoverable code and original Git diagnostics',async t=>{
  const f=await fixture(t,{failures:99});
  await assert.rejects(gitCommand(f.root,['read-tree',f.commit],{env:f.env}),error=>{
    assert.equal(error.code,'EINTR');
    assert.equal(error.gitExitCode,128);
    assert.equal(error.attempts,3);
    assert.match(error.message,/Interrupted system call/);
    assert.equal(recoveryDecision({workerCompleted:true},error)?.action,'integrate-only');
    return true;
  });
  assert.equal(await f.count(),3);
});

test('a missing object remains a genuine Git failure, with no retry',async t=>{
  const f=await fixture(t,{failures:0});
  await assert.rejects(gitCommand(f.root,['read-tree','f'.repeat(40)],{env:f.env}),{code:128});
  assert.equal(await f.count(),1);
});

test('an interruption followed by an actual index lock stops without removing the lock',async t=>{
  const f=await fixture(t),index=path.join(f.root,'private.index');
  await writeFile(index+'.lock','another writer\n');
  await assert.rejects(gitCommand(f.root,['read-tree',f.commit],{
    env:{...f.env,GIT_INDEX_FILE:index}
  }),error=>error.code===128&&error.attempts===2&&/index.lock/.test(error.message));
  assert.equal(await f.count(),2);
  assert.equal(await readFile(index+'.lock','utf8'),'another writer\n');
});

test('working-tree changes and non-idempotent commands are classified but never replayed',async t=>{
  const f=await fixture(t,{command:'cherry-pick'});
  await assert.rejects(gitCommand(f.root,['cherry-pick',f.commit],{env:f.env}),{code:'EINTR',attempts:1});
  assert.equal(await f.count(),1);
  await rm(f.env.GIT_TEST_COUNT);
  const env={...f.env,GIT_TEST_COMMAND:'read-tree'};
  await assert.rejects(gitCommand(f.root,['read-tree','-m','-u',f.commit],{env}),{code:'EINTR',attempts:1});
  assert.equal(await f.count(),1);
});

test('cancellation during interrupted IO prevents another Git invocation',async t=>{
  const f=await fixture(t,{failures:99}),controller=new AbortController();
  const pending=gitCommand(f.root,['read-tree',f.commit],{env:f.env,signal:controller.signal});
  const checked=assert.rejects(pending,error=>error.name==='AbortError'||error.code==='ABORT_ERR');
  for(let i=0;i<100;i++){
    if(await f.count().catch(()=>0))break;
    await new Promise(resolve=>setTimeout(resolve,2));
  }
  controller.abort();
  await checked;
  assert.equal(await f.count(),1);
});

test('streamed patch interruption is classified without appending duplicate partial output',async t=>{
  const f=await fixture(t,{command:'diff'}),target=path.join(f.root,'patch');
  await writeFile(target,'earlier patch\n');
  await assert.rejects(gitCommandToFile(f.root,['diff',f.commit],target,{env:f.env,append:true}),{code:'EINTR'});
  assert.equal(await f.count(),1);
  assert.equal(await readFile(target,'utf8'),'earlier patch\n');
});

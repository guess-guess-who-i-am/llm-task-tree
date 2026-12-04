import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {assertIntegratedRevision} from './evidence-recheck.js';

function gitFor(root){
  return async(...args)=>{
    const options=args.at(-1)&&typeof args.at(-1)==='object'&&!Array.isArray(args.at(-1))?args.pop():{};
    return await new Promise((resolve,reject)=>{
      const child=spawn('git',['-C',root,...args],{env:{...process.env,...options.env},stdio:['pipe','pipe','pipe']});
      let stdout='',stderr='';
      child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
      child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
      child.once('error',reject);
      child.once('close',code=>code===0?resolve(stdout.trim()):reject(Error(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`)));
      child.stdin.end(options.input);
    });
  };
}

test('a release-branch commit can be rechecked while unreachable from current HEAD',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'release-ref-review-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=gitFor(root);
  await git('init','-q');
  const mainTree=await git('mktree',{input:''});
  const mainCommit=await git('commit-tree',mainTree,'-m','mainline',{env:{GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test'}});
  await git('update-ref','refs/heads/main',mainCommit);await git('symbolic-ref','HEAD','refs/heads/main');
  const releaseTree=await git('mktree',{input:''});
  const releaseCommit=await git('commit-tree',releaseTree,'-m','release',{env:{GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test'}});
  await git('update-ref','refs/heads/release',releaseCommit);
  assert.notEqual(await git('merge-base','--is-ancestor',releaseCommit,mainCommit).then(()=>true,()=>false),true);
  await assertIntegratedRevision(root,releaseCommit);
});

test('an existing but unreferenced commit cannot be selected for recheck',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'unreachable-review-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=gitFor(root);
  await git('init','-q');
  const tree=await git('mktree',{input:''});
  const orphan=await git('commit-tree',tree,'-m','orphan',{env:{GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test'}});
  await assert.rejects(()=>assertIntegratedRevision(root,orphan),{code:'REVIEW_REVISION_UNAVAILABLE'});
});

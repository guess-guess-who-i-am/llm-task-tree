import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod,symlink,utimes} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import * as tracker from './turn-tracker.js';
import {expandTurnMarker,compactTurnMarker} from './turn-marker.js';
const kit=path.resolve(import.meta.dirname,'..');
const tree=child=>`# Task tree\n## ROOT - 目标\n- Problem: 如何交付？\n- CurrentResult: 待验证。\n${child?'- SubtreeFile: '+child+'\n':''}# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'tree-hook-narrow-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'llm-task-tree'));
 await mkdir(path.join(root,'subtrees'));
 await writeFile(path.join(root,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:kit}));
 await writeFile(path.join(root,'task-tree.md'),tree('subtrees/work.md'));
 await writeFile(path.join(root,'subtrees/work.md'),tree());
 return root;
}
function hook(root,name,env={}){
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[path.join(kit,'templates/codex/hooks',name)],{cwd:root,env:{...process.env,TASK_TREE_EXECUTION_SCOPE:'',...env}});
  let stdout='',stderr='';const timer=setTimeout(()=>child.kill('SIGKILL'),4000);
  child.stdout.on('data',v=>stdout+=v);child.stderr.on('data',v=>stderr+=v);
  child.on('error',reject);child.on('close',code=>{clearTimeout(timer);resolve({code,stdout,stderr});});
  child.stdin.end(JSON.stringify({cwd:root,session_id:'resume',turn_id:'again'}));
 });
}
test('resume preflight and postflight never run whole-project Git status',async t=>{
 const root=await fixture(t),bin=path.join(root,'bin');await mkdir(bin);
 const called=path.join(root,'git-called');
 await writeFile(path.join(bin,'git'),`#!/bin/sh\nprintf called >> '${called}'\nprintf ' M result.js\\0'\n`);await chmod(path.join(bin,'git'),0o755);
 await writeFile(path.join(root,'result.js'),'unrelated artifact');
 const env={PATH:bin+path.delimiter+process.env.PATH};
 const pre=await hook(root,'turn-start.mjs',env);assert.equal(pre.code,0,pre.stderr);
 const marker=expandTurnMarker(JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/turns/resume-again.json'),'utf8')));
 assert.equal(marker.baseline.mode,'tree-content');
 assert.deepEqual(Object.keys(marker.baseline.files).sort(),['subtrees/work.md','task-tree.md']);
 await writeFile(path.join(root,'subtrees/work.md'),tree().replace('待验证','已验证'));
 const post=await hook(root,'stop-postflight.mjs',env);assert.equal(post.code,0,post.stderr);
 const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
 assert.deepEqual(status.changedFiles,['subtrees/work.md']);assert.deepEqual(status.substantiveFiles,[]);
 await assert.rejects(readFile(called),{code:'ENOENT'},'neither lifecycle boundary may invoke Git');
});
test('tree content snapshots detect repeated dirty edits, linked additions, deletions and cycles',async t=>{
 const root=await fixture(t);assert.equal(typeof tracker.treeChangeIndex,'function');
 const before=await tracker.treeChangeIndex(root);
 const child=path.join(root,'subtrees/work.md');
 await writeFile(child,tree('task-tree.md').replace('待验证','已验证'));
 await utimes(child,new Date(0),new Date(0));
 const after=await tracker.treeChangeIndex(root);
 assert.deepEqual(tracker.diffWorkspaceSnapshots(before,after),['subtrees/work.md']);
 await writeFile(child,tree('subtrees/new.md'));await writeFile(path.join(root,'subtrees/new.md'),tree());
 const added=await tracker.treeChangeIndex(root);assert.ok(added.files['subtrees/new.md']);
 await rm(child);const deleted=await tracker.treeChangeIndex(root);
 assert.deepEqual(tracker.diffWorkspaceSnapshots(added,deleted),['subtrees/new.md','subtrees/work.md']);
});
test('tree snapshots stay in their assigned tree and reject external symlinks',async t=>{
 const root=await fixture(t);assert.equal(typeof tracker.treeChangeIndex,'function');
 const scoped=await tracker.treeChangeIndex(root,{activeTreePath:'subtrees/work.md'});
 assert.deepEqual(Object.keys(scoped.files),['subtrees/work.md']);
 await symlink(os.tmpdir(),path.join(root,'external'));
 await writeFile(path.join(root,'task-tree.md'),tree('external/other.md'));
 await assert.rejects(tracker.treeChangeIndex(root),/符号链接/);
});

test('postflight upgrading a legacy whole-workspace marker never reports unrelated artifacts deleted',async t=>{
 const root=await fixture(t),dir=path.join(root,'.task-tree-maintenance/turns');await mkdir(dir,{recursive:true});
 await writeFile(path.join(dir,'resume-again.json'),JSON.stringify(compactTurnMarker({startedAtMs:Date.now(),activeTreePath:'task-tree.md',baseline:{mode:'git',files:{'result.js':{sig:' M'},'assets/movie.mp4':{sig:'??'}}}})));
 const post=await hook(root,'stop-postflight.mjs');assert.equal(post.code,0,post.stderr);
 const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
 assert.deepEqual(status.changedFiles.sort(),['subtrees/work.md','task-tree.md']);assert.deepEqual(status.substantiveFiles,[]);
});

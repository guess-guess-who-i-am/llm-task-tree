import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
for(const repaired of [false,true])test(`final review materializes only its consumed candidate (repair=${repaired})`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-checkout-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'result.txt'),'delivered');
 const workspace=createGitWorkspaceManager({projectRoot:root}),state={...await workspace.prepare('initial',{materialize:false}),runId:'initial'};
 const events=[];workspace.setTimingObserver(event=>events.push(event));
 const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async({cwd})=>{
  assert.equal(await readFile(path.join(cwd,'result.txt'),'utf8'),'delivered');
  if(repaired)await writeFile(path.join(cwd,'checked.txt'),'verified correction');
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际产物已确认'})};
 }});
 const receipt=await executor.reviewIntegrated(state,{nodeId:'ROOT',objective:'交付结果'});
 assert.equal(receipt.review.verdict,'pass');
 if(repaired)assert.equal(await readFile(path.join(root,'checked.txt'),'utf8'),'verified correction');
 assert.equal(events.filter(e=>e.command==='worktree'&&e.args[1]==='add').length,1,
  'only the checker candidate is consumed; an unused integration checkout must not be created');
});

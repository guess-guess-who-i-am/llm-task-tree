import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
const tree='# LLM Task Graph\n\n## ROOT - 目标\n- Problem: 交付可用结果\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n';
for(const invalid of [false,true])test(`review publication reuses the final Git inventory (${invalid?'reject newly generated invalid tree':'publish without an extra full scan'})`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-publication-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 const manager=createGitWorkspaceManager({projectRoot:root});let modelDone=false,postReviewScans=0;
 const workspace=new Proxy(manager,{get(target,key,receiver){const value=Reflect.get(target,key,receiver);if(typeof value!=='function')return value;
  return (...args)=>{if(key==='inspectChanges'&&modelDone)postReviewScans++;return Reflect.apply(value,receiver,args);};}});
 const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
  if(invalid){await mkdir(path.join(options.cwd,'trees'),{recursive:true});await writeFile(path.join(options.cwd,'trees/new.md'),'# LLM Task Graph\n\n## broken\n');}
  modelDone=true;return {status:'completed',structuredOutput:JSON.stringify({verdict:'pass',reason:'result checked'})};
 }});
 const state=await executor.prepare('publication');await writeFile(path.join(state.workerPath,'result.txt'),'actual output');
 if(invalid){await assert.rejects(executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'交付结果'}),/节点标题必须/);
  await assert.rejects(readFile(path.join(root,'result.txt')),{code:'ENOENT'});
 }else{const result=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'交付结果'});
  assert.equal(result.status,'completed');assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'actual output');
  assert.equal(postReviewScans,1,'only the required commit inventory remains; tree validation reuses the resulting delta');}
});

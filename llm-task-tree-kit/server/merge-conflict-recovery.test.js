import test from 'node:test';
import assert from 'node:assert/strict';
import {runMergeConflictWithRecovery} from './merge-conflict-recovery.js';
const stalled=()=>Object.assign(new Error('same observation'),{code:'MERGE_CONFLICT_STALLED'});
const session=()=>({runtimeToolNames:[],executionMode:'merge-conflict',tools:[{function:{name:'merge_conflict_read'}}],toolHandler:()=>{},
 completionGuard:async()=>({status:'missing',signature:'retained-index',message:'still unmerged'})});
test('binary capability blocker gets full execution on the same candidate once',async()=>{
 let calls=0;
 const result=await runMergeConflictWithRecovery({session:session(),options:{cwd:'/retained/zip'},startTurn:async options=>{
  if(++calls===1)return {status:'blocked',error:{code:'MERGE_CONFLICT_CAPABILITY_REQUIRED',message:'ZIP contents need inspection'}};
  assert.equal(options.cwd,'/retained/zip');assert.equal(options.runtimeToolNames,undefined);
  assert.match(options.prompt,/ZIP contents need inspection/);
  return {status:'completed'};
 }});
 assert.equal(calls,2);assert.equal(result.status,'completed');
});
for(const thrown of [false,true])test(`resolver stall transfers same candidate to full execution (${thrown?'throw':'receipt'})`,async()=>{
 let calls=0,notices=0;const original=session();
 const result=await runMergeConflictWithRecovery({session:original,objective:'保留双方成果',context:'当前方法与新增结果',options:{cwd:'/retained/candidate',environment:{TASK_TREE_QUALITY_MODE:'advisory'}},onRecovery:()=>notices++,startTurn:async o=>{
  if(++calls===1){assert.deepEqual(o.runtimeToolNames,[]);if(thrown)throw stalled();return {status:'failed',error:stalled()};}
  assert.equal(o.cwd,'/retained/candidate');assert.equal(o.runtimeToolNames,undefined);assert.equal(o.tools,undefined);assert.equal(o.toolHandler,undefined);
  assert.equal(o.executionMode,'merge-recovery');assert.equal(o.forceNewThread,true);assert.equal(o.persistDialogue,false);
  assert.match(o.prompt,/当前方法与新增结果/);assert.equal(o.environment.TASK_TREE_QUALITY_MODE,'advisory');
  const guard=await o.completionGuard();assert.equal(guard.signature,'retained-index');assert.doesNotMatch(guard.message,/merge_conflict_read/);
  return {status:'completed'};
 }});
 assert.equal(result.status,'completed');assert.equal(calls,2);assert.equal(notices,1);
});
test('network errors, explicit semantic blockers and stopped runs never restart',async()=>{
 for(const result of [{status:'failed',error:{code:'MODEL_HEADERS_TIMEOUT'}},{status:'blocked',error:{code:'MERGE_CONFLICT_BLOCKED'}},{status:'stopped',error:stalled()}]){
  let calls=0;assert.equal(await runMergeConflictWithRecovery({session:session(),options:{cwd:'/retained'},startTurn:async()=>{calls++;return result;}}),result);assert.equal(calls,1);
 }
});
test('cancellation before handoff keeps the candidate and starts no recovery',async()=>{
 const c=new AbortController();c.abort(new Error('user stopped'));let calls=0;
 await assert.rejects(runMergeConflictWithRecovery({session:session(),options:{cwd:'/retained',signal:c.signal},startTurn:async()=>{calls++;return {status:'failed',error:stalled()};}}),/user stopped/);
 assert.equal(calls,1);
});
test('a failed full executor is returned without recursively restarting the restricted resolver',async()=>{
 let calls=0;const failed={status:'failed',error:{code:'REAL_SEMANTIC_FAILURE'}};
 const result=await runMergeConflictWithRecovery({session:session(),options:{cwd:'/retained'},startTurn:async()=>++calls===1?{status:'failed',error:stalled()}:failed});
 assert.equal(result,failed);assert.equal(calls,2);
});

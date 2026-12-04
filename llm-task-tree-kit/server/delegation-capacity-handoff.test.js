import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAdaptiveNodeExecution,NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';
import {acquireAgentSlot,serveAgentCapacity,runWithAgentSlot} from './agent-capacity.js';

for(const gate of ['checkpoint','start'])test(`delegation releases parent capacity before nested ${gate} work`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'delegation-capacity-')),socketPath=path.join(root,'broker.sock');
 const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});
 t.after(async()=>{await broker.close();await rm(root,{recursive:true,force:true});});
 const controller=new AbortController(),options={socketPath,signal:controller.signal},parent={options,lease:await acquireAgentSlot(options)};
 const entered=Promise.withResolvers();let nestedAcquired=false,queued=false;
 const nested=async()=>{entered.resolve();const lease=await acquireAgentSlot({...options,onQueued:()=>{queued=true;}});nestedAcquired=true;await lease.release();};
 const coordinator={async start(jobs){if(gate==='start')await nested();return {id:'delegated',jobs};},async wait(){return {status:'accepted',jobs:[],result:{}};}};
 const execute=createAdaptiveNodeExecution({state:{workerPath:root,snapshotCommit:'base'},nodeId:'ROOT',treeScope:{tree:{path:'task-tree.md'}},
 workspace:{async hasChanges(){return gate==='checkpoint';},async checkpoint(){await nested();return {appliedFiles:[],treeChanges:[]};}},coordinator});
 const deadline=setTimeout(()=>controller.abort(new Error('test capacity gate did not advance')),1500);deadline.unref();
 try{
  const result=await runWithAgentSlot(parent,()=>execute(NODE_EXECUTION_TOOL.function.name,{jobs:[{taskId:'a',instruction:'交付独立A'},{taskId:'b',instruction:'交付独立B'}]},{signal:controller.signal}));
  assert.equal(result.ok,true);assert.equal(nestedAcquired,true);assert.equal(queued,false);
  assert.equal(broker.stats().active,1,'parent reacquires capacity before returning to its runtime');
 }finally{clearTimeout(deadline);await parent.lease?.release();}
});

for(const outcome of ['failure','cancel'])test(`delegation ${outcome} preserves capacity ownership`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'delegation-capacity-')),socketPath=path.join(root,'broker.sock');
 const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});
 t.after(async()=>{await broker.close();await rm(root,{recursive:true,force:true});});
 const controller=new AbortController(),options={socketPath,signal:controller.signal},parent={options,lease:await acquireAgentSlot(options)};
 const cause=new Error('controlled preparation failure');
 const execute=createAdaptiveNodeExecution({state:{workerPath:root,snapshotCommit:'base'},nodeId:'ROOT',treeScope:{tree:{path:'task-tree.md'}},
  workspace:{async hasChanges(){return true;},async checkpoint(){
   const nested=await acquireAgentSlot(options);await nested.release();
   if(outcome==='cancel')controller.abort(cause);
   throw cause;
  }},coordinator:{async start(){assert.fail('failed preparation must not start children');}}});
 try{
  await assert.rejects(runWithAgentSlot(parent,()=>execute(NODE_EXECUTION_TOOL.function.name,{jobs:[{taskId:'a',instruction:'交付A'},{taskId:'b',instruction:'交付B'}]},{signal:controller.signal})),
   error=>outcome==='cancel'?error===cause:error.code==='DELEGATION_PREPARATION_FAILED');
  assert.equal(broker.stats().active,outcome==='cancel'?0:1);
  assert.equal(Boolean(parent.lease),outcome!=='cancel');
 }finally{await parent.lease?.release();}
});

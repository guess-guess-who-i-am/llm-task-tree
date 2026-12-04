import {mkdtemp,writeFile,mkdir,readFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import test from 'node:test';
test('HTTP flow rebuild, nested drift, status sync and evidence index stay consistent',async()=>{
const root=path.resolve(import.meta.dirname,'..'),scratch=await mkdtemp(path.join(os.tmpdir(),'semantic-flow-http-'));
let child,log='',code;
const startedAt=new Date().toISOString(),begin=performance.now();
try{
 const home=path.join(scratch,'home');await mkdir(home);
 await mkdir(path.join(scratch,'subtrees'));
 await writeFile(path.join(scratch,'subtrees/retained-worker.md'),'# LLM Task Graph\n## P_RETAINED - 其它运行的保留分支\n# GraphState\n# Edges\n');
 await writeFile(path.join(scratch,'task-tree.md'),'# LLM Task Graph\n## ROOT - 系统\n- Completion: 进行中\n## CLIN - 临床\n- Completion: 未开始\n## MODAL - 模态\n- Completion: 未开始\n## ENGINE - 实现\n- Completion: 未开始\n## VERIFY - 验证\n- Completion: 未开始\n# GraphState\n- Current: ROOT\n- Next: ENGINE\n# Edges\n');
 child=spawn(process.execPath,[path.join(root,'server.js')],{cwd:root,env:{...process.env,PORT:'0',HOST:'127.0.0.1',TASK_TREE_PROJECT_ROOT:scratch,CODEX_HOME:home,TASK_TREE_NO_OPEN:'1',TASK_TREE_GLOBAL_ENV_FILE:path.join(scratch,'none.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(scratch,'api.json')},stdio:['ignore','pipe','pipe']});
 child.stdout.on('data',v=>log+=v);child.stderr.on('data',v=>log+=v);
 child.once('exit',v=>{code=v;});
 const until=Date.now()+20000;let url;
 while(Date.now()<until){
  url=log.match(/Task tree app running at (http:\/\/[^\s]+)/)?.[1];if(url)break;
  if(code!==undefined)throw Error('server exited '+code);
  await new Promise(r=>setTimeout(r,50));
 }
 if(!url)throw Error('startup timeout');
 const call=async(endpoint,body,method='POST')=>{const r=await fetch(url+endpoint,{...(body?{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(5000)});if(!r.ok)throw Error('HTTP '+r.status+' '+await r.text());return r.json();};
 const driftBefore=await call('/api/flow-script/drift?mode=project');
 const rebuilt=await call('/api/flow-script/rebuild',{mode:'project',reason:'语义ID HTTP回放'});
 const stored=JSON.parse(await readFile(path.join(scratch,'scripts/project.json'),'utf8'));
 const ids=[];const visit=items=>{for(const item of items||[]){if(item.nodeId&&item.type==='task')ids.push(item.nodeId);for(const v of Object.values(item))if(Array.isArray(v))visit(v);}};
 visit(stored.blocks||stored.script?.blocks);assert.deepEqual(ids,['ROOT','CLIN','MODAL','ENGINE','VERIFY']);
 const driftAfter=await call('/api/flow-script/drift?mode=project');
 const tasks=stored.blocks.filter(b=>b.type==='task');
 const nested=[{type:'ifElse',id:'condition',condition:'ready',body:[{type:'repeat',id:'loop',times:2,body:tasks.slice(0,3).map(b=>({...b,status:'done'}))}],elseBody:tasks.slice(3).map(b=>({...b,status:'done'}))}];
 await call('/api/flow-script',{mode:'project',script:{blocks:nested,focusId:'ENGINE'},reason:'嵌套状态回放'},'PUT');
 const beforeTreeSave=await readFile(path.join(scratch,'scripts/project.json'),'utf8');
 const originalTree=await readFile(path.join(scratch,'task-tree.md'),'utf8');
 // The semantic tree may change completion independently from the execution script.
 const save=await call('/api/tree',{markdown:originalTree.replace('Completion: 未开始','Completion: 已完成'),reason:'独立逻辑树保存'},'PUT');
 assert.equal(save.ok,true);
 assert.equal(await readFile(path.join(scratch,'scripts/project.json'),'utf8'),beforeTreeSave,'saving a tree must not synchronize execution block status');
 // Node patch uses the same independence contract.
 const patch=await call('/api/tree/node-patch',{nodeId:'ENGINE',fields:{Completion:'已完成'},reason:'逻辑节点独立更新'});
 assert.equal(patch.ok,true);
 assert.equal(await readFile(path.join(scratch,'scripts/project.json'),'utf8'),beforeTreeSave);
 await call('/api/tree',{markdown:originalTree,reason:'还原语义测试基线'},'PUT');
 const nestedBefore=await call('/api/flow-script/drift?mode=project');
 assert.deepEqual(nestedBefore.drift.statusMismatch.map(x=>x.nodeId),ids);
 assert.deepEqual(nestedBefore.stepPacks.map(x=>x.nodeId),ids,'nested delivery evidence must appear in stepPacks');
 const sync=await call('/api/flow-script/sync-status',{mode:'project',reason:'嵌套状态回放'});
 assert.equal(sync.statusSynced,5);
 const nestedAfter=await call('/api/flow-script/drift?mode=project');
 assert.equal(nestedAfter.drift.drifted,false);
 const persisted=JSON.parse(await readFile(path.join(scratch,'scripts/project.json'),'utf8'));
 assert.equal(persisted.blocks[0].body[0].times,2);assert.equal(persisted.focusId,'ENGINE');
 const syncAgain=await call('/api/flow-script/sync-status',{mode:'project'});assert.equal(syncAgain.statusSynced,0);

 assert.equal(driftAfter.drifted??driftAfter.drift?.drifted,false);

}catch(error){throw new Error(error.message+'\nServer: '+log,{cause:error});}
finally{
 if(child&&code===undefined){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}
 await rm(scratch,{recursive:true,force:true});
}

});

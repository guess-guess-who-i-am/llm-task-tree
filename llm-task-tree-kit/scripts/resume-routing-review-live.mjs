// Recheck already-integrated synthetic deliverables; do not rerun any Worker.
import {readFile,writeFile} from 'node:fs/promises';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {createDirectNodeWorkspace} from '../server/direct-node-workspace.js';
import {startCodexTurn} from '../server/codex-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('exit',resolve));
}else{
  const source=path.resolve(import.meta.dirname,'..');
  const old=JSON.parse(await readFile(path.join(source,'docs/execution-routing-live-20261018.json')));
  const state=JSON.parse(await readFile(path.join(old.fixture,'.task-tree-direct-state.json')));
  const direct=state.runs.find(r=>r.nodeId==='MODULES');
  const parallel=JSON.parse(await readFile(path.join(old.fixture,'.task-tree-runs',direct.parallel.id+'.json')));
  if(parallel.jobs.some(j=>j.status!=='completed'))throw new Error('Only completed Workers may be reused');
  const record={createdAt:new Date().toISOString(),fixture:old.fixture,originalRunId:direct.id,originalParallelId:parallel.id,
    reusedWorkers:parallel.jobs.map(j=>j.taskId),workerRequests:0,timings:[],phases:[]};
  const executor=createDirectNodeWorkspace({projectRoot:old.fixture,startTurn:options=>startCodexTurn({...options,environment:{
    ...options.environment,TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',TASK_TREE_QUALITY_MODE:'advisory'}})});
  const start=Date.now();
  try{
    record.receipt=await executor.reviewIntegrated({runId:parallel.id,snapshotCommit:parallel.reviewBaselineCommit||parallel.workspace.snapshotCommit},
      {nodeId:'MODULES',objective:direct.prompt,output:parallel.jobs.map(j=>j.taskId+': '+j.output).join('\n'),
        sharedContract:parallel.sharedContract,treeFile:'task-tree.md',onPhase:(phase,message)=>{record.phases.push({phase,message,ms:Date.now()-start});console.log(phase);},onTiming:t=>record.timings.push(t)});
    const tested=await promisify(execFile)(process.execPath,['--test','test/csv.test.mjs','test/lru.test.mjs','test/dag.test.mjs'],{cwd:old.fixture});
    record.tests={passed:true,output:tested.stdout};record.ok=record.receipt.review.verdict==='pass';
  }catch(error){record.ok=false;record.error={code:error.code,message:error.message};process.exitCode=1;}
  record.wallMs=Date.now()-start;record.finishedAt=new Date().toISOString();
  await writeFile(path.join(source,'docs/execution-routing-resumed-review-20261018.json'),JSON.stringify(record,null,2)+'\n');
  console.log(JSON.stringify({ok:record.ok,wallMs:record.wallMs,reusedWorkers:record.reusedWorkers,error:record.error}));
}

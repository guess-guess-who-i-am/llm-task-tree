import {readFile, writeFile, rename} from 'node:fs/promises';
import path from 'node:path';

// A separate checkpoint writer never races the benchmark's authoritative file.
// It records real API snapshots, not inferred completion or reconstructed tools.
const args=process.argv.slice(2);
const input=path.resolve(args[0] || 'docs/node-granularity-glm-incremental-review-live.json');
const output=input.replace(/\.json$/, '-checkpoint.json');
const pid=Number(args[1]);
const alive=()=>{if(!pid)return false;try{process.kill(pid,0);return true;}catch{return false;}};
let checkpoint;
try{checkpoint=JSON.parse(await readFile(output,'utf8'));}
catch(error){if(error.code!=='ENOENT')throw error;checkpoint={schema:'node-granularity-checkpoint/v1',source:input,cases:{}};}
do{
  const evidence=JSON.parse(await readFile(input,'utf8'));
  await Promise.all(evidence.cases.filter(c=>c.runId&&c.base&&!c.interruption&&!c.finishedAt).map(async c=>{
    try{
      const response=await fetch(`${c.base}/api/codex/run/${c.runId}`,{signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw new Error(`run HTTP ${response.status}`);
      const {run}=await response.json();
      let parallelRun=null;
      if(run.parallel?.id){
        const parallel=await fetch(`${c.base}/api/codex/parallel/${run.parallel.id}`,{signal:AbortSignal.timeout(5000)});
        if(!parallel.ok)throw new Error(`parallel HTTP ${parallel.status}`);
        parallelRun=(await parallel.json()).run;
      }
      checkpoint.cases[c.id]={runId:c.runId,fixture:c.fixture,observedAt:new Date().toISOString(),
        observedElapsedMs:Date.now()-Date.parse(run.createdAt),run,parallelRun};
    }catch(error){
      // Keep the last successful snapshot if a service has just terminated.
      if(checkpoint.cases[c.id])checkpoint.cases[c.id].observationError=error.message;
    }
  }));
  checkpoint.updatedAt=new Date().toISOString();
  const temporary=`${output}.${process.pid}.tmp`;
  await writeFile(temporary,JSON.stringify(checkpoint,null,2)+'\n');
  await rename(temporary,output);
  if(alive())await new Promise(resolve=>setTimeout(resolve,10000));
}while(alive());
console.log(JSON.stringify({output,cases:Object.keys(checkpoint.cases).length}));

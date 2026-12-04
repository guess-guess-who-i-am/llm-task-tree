import {readdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';

// A finished run keeps its result, its jobs and its recovery state, but not the
// full event stream that accumulated while it ran. Records reached 60 MB each,
// so both the heap and every subsequent write grew with the run's age.
const TERMINAL=new Set(['accepted','failed','stopped']);
const KEEP_EVENTS=200;

export function compactRunRecord(run,{keepEvents=KEEP_EVENTS}={}){
  if(!run||typeof run!=='object')return {changed:false,run};
  if(!TERMINAL.has(run.status))return {changed:false,run};
  let changed=false;
  const next={...run};
  if(Array.isArray(run.events)&&run.events.length>keepEvents){
    next.events=run.events.slice(-keepEvents);
    changed=true;
  }
  if(Array.isArray(run.jobs)){
    const jobs=run.jobs.map(job=>{
      if(!job||typeof job!=='object')return job;
      const trimmed={...job};
      let touched=false;
      // Live output and per-round activity are transport detail for a running
      // branch. A finished branch keeps its result, failure and receipts.
      for(const key of ['streamActivity','liveOutput','requestActivity','activeTools','hookActivity']){
        if(trimmed[key]!==undefined&&trimmed[key]!==null){
          delete trimmed[key];touched=true;
        }
      }
      if(Array.isArray(trimmed.completedTools)&&trimmed.completedTools.length>50){
        trimmed.completedTools=trimmed.completedTools.slice(-50);touched=true;
      }
      // The same delivered path list was stored in the job, inside its
      // delivery receipt and again in the run result — three copies of a list
      // that can hold tens of thousands of entries. Keep the job's copy, which
      // is the one every reader uses.
      const delivery=trimmed.workerDelivery;
      if(delivery&&typeof delivery==='object'&&Array.isArray(delivery.changedFiles)
        &&Array.isArray(trimmed.changedFiles)
        &&delivery.changedFiles.length===trimmed.changedFiles.length){
        trimmed.workerDelivery={...delivery};delete trimmed.workerDelivery.changedFiles;
        touched=true;
      }
      if(touched)changed=true;
      return touched?trimmed:job;
    });
    if(changed)next.jobs=jobs;
  }
  return {changed,run:changed?next:run};
}

export async function compactRunRecords(projectRoot,{signal,maxAgeMs=6*3600000,now=Date.now(),onlyIds}={}={}){
  const dir=path.join(projectRoot,'.task-tree-runs');
  const result={scanned:0,compacted:0,savedBytes:0,errors:[]};
  let entries;
  try{entries=await readdir(dir,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return result;throw error;}
  const allowed=onlyIds?new Set([...onlyIds].map(id=>`${id}.json`)):null;
  for(const entry of entries){
    signal?.throwIfAborted();
    if(!entry.isFile()||!entry.name.endsWith('.json')||entry.name==='context-index.json')continue;
    if(allowed&&!allowed.has(entry.name))continue;
    const file=path.join(dir,entry.name);
    try{
      const info=await stat(file);
      // Recently written records may still be the live run's own copy.
      if(now-info.mtimeMs<maxAgeMs)continue;
      result.scanned++;
      const before=await readFile(file,'utf8');
      let run;try{run=JSON.parse(before);}catch{result.errors.push({file:entry.name,reason:'invalid-json'});continue;}
      const {changed,run:compacted}=compactRunRecord(run);
      if(!changed)continue;
      const after=`${JSON.stringify(compacted,null,2)}\n`;
      const temporary=`${file}.${process.pid}.tmp`;
      await writeFile(temporary,after,{mode:0o600});
      await rename(temporary,file);
      result.compacted++;
      result.savedBytes+=Math.max(0,Buffer.byteLength(before)-Buffer.byteLength(after));
    }catch(error){
      if(signal?.aborted)throw error;
      result.errors.push({file:entry.name,reason:error.code||error.message});
    }
  }
  return result;
}

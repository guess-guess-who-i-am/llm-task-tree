import {writeFile,rename} from 'node:fs/promises';
import {createCheckpointQueue} from './checkpoint-queue.js';

// Serialize when the writer becomes ready, rather than holding a full history
// string in every queued save. Updates during IO require one later generation.
export function createDirectStateStorage({stateFile,timingFile,snapshot,timing,write=writeFile}){
 const owner={id:'direct-state'};
 const queue=createCheckpointQueue(async()=>{
  const content=JSON.stringify(snapshot()),timingContent=JSON.stringify(timing());
  for(const [file,text] of [[stateFile,content],[timingFile,timingContent]]){
   const temporary=`${file}.${process.pid}.tmp`;
   await write(temporary,text,{mode:0o600});await rename(temporary,file);
  }
 });
 return {save:()=>queue.enqueue(owner),drain:()=>queue.drain()};
}

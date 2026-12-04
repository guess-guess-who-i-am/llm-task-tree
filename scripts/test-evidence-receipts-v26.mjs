// Additive parser; frozen experiments retain original status and raw evidence.
import {parseContinuationTestEvidence as previous} from './test-evidence-receipts-v19.mjs';
export function parseContinuationTestEvidence(events,count){
 const x=previous(events,count),observedPassCounts=[...x.observedPassCounts];
 for(const e of events){
  if(e.method!=='tool/completed'||e.params?.toolName!=='exec_command'||e.params?.result?.ok!==true)continue;
  // Host readback labels a real log's complete summary, not assistant prose.
  for(const m of String(e.params.result.stdout||'').matchAll(/^log\.RESULT pass=(\d+) fail=(\d+) total=(\d+)\s*$/gm)){
   const [,pass,fail,total]=m.map(Number);if(fail===0&&pass>0&&pass===total)observedPassCounts.push(pass);
  }
 }
 return{...x,observedPassCounts,supported:observedPassCounts.includes(count)?true:null};
}

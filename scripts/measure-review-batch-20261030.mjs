import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createCompletionReviewReadonly} from '../llm-task-tree-kit/server/completion-review-readonly.js';
import {runReadWaves} from '../llm-task-tree-kit/server/read-wave.js';

const samples=[];
for(const mode of ['serial','batch']){
  const verifier=await createCompletionReviewReadonly({cwd:process.cwd()}),intervals=[];
  const started=performance.now(),waveEvents=[];
  const execute=async(_,i)=>{
    const start=performance.now();
    const result=await verifier.call('completion_review_verify',{command:`node -e 'setTimeout(()=>console.log("evidence-${i}"),200)'`,yieldMs:30000});
    intervals.push({id:i,startMs:start-started,endMs:performance.now()-started,exitCode:result.exitCode});
    assert.equal(result.exitCode,0,result.stderr);assert.equal(result.stdout,`evidence-${i}\n`);return result;
  };
  try{
    if(mode==='serial')for(const i of [0,1,2])await execute(i,i);
    else await runReadWaves([0,1,2],execute,{initialWidth:3,maxWidth:3,onWave:wave=>waveEvents.push(wave)});
    samples.push({mode,wallMs:performance.now()-started,intervals,waveEvents,assertions:6});
  }finally{await verifier.close();}
}
assert.ok(samples[1].waveEvents[0].width===3);
const report={scope:'One function-level controlled comparison: identical 3x200ms OS-sandbox verification commands; excludes model, global Hook and project-level work. Not a universal agent speedup.',samples,speedup:samples[0].wallMs/samples[1].wallMs};
await writeFile('docs/review-batching-functions-20261030.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({samples:samples.map(({mode,wallMs})=>({mode,wallMs})),speedup:report.speedup}));

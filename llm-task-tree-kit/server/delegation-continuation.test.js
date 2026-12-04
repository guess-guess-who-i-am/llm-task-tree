import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

// Execute the real HTTP entry decision without a provider or a mutable project.
// Candidate reuse is independent: this tests only the old graph binding.
const source=await readFile(new URL('../server.js',import.meta.url),'utf8');
const expression=source.match(/const resumedParallel = ([^;]+);/)[1];
async function binding(body,resumeRun,guidanceParallel){
  const calls=[];
  const result=await vm.runInNewContext(`(async()=>(${expression}))()`,{
    body,resumeRun,guidanceParallel,parallelCodex:{async snapshot(id){calls.push(id);return {id,jobs:[{taskId:'old'}]};}}
  });
  return {result,calls};
}
for(const workerCompleted of [false,true])test(`typed new plan never binds to the retained old graph (completed=${workerCompleted})`,async()=>{
  const {result,calls}=await binding({prompt:'改用新数据并行实验'}, {parallel:{id:'old'},workerCompleted});
  assert.equal(result,null,'new model-supplied jobs must reach coordinator.start instead of being discarded by resume');
  assert.deepEqual(calls,[]);
});
test('explicit recovery still binds to the old graph without replaying a planner',async()=>{
  const {result,calls}=await binding({resumeRunId:'direct'}, {parallel:{id:'old'},workerCompleted:false});
  assert.equal(result.id,'old');assert.deepEqual(calls,['old']);
});
test('explicit recovery reuses its already validated guidance snapshot',async()=>{
  const validated={id:'old',jobs:[{taskId:'old'}]};
  const {result,calls}=await binding({resumeRunId:'direct'}, {parallel:{id:'old'}},validated);
  assert.equal(result,validated);assert.deepEqual(calls,[]);
});

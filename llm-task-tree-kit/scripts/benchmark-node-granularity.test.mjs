import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {verifyFixture, createExperimentQueue} from './benchmark-node-granularity.mjs';

test('resume preserves completed and interrupted observations, scheduling only never-started cases',()=>{
  const cases=[{id:'small-w1-r0',finishedAt:'done',eligible:true},
    {id:'small-w2-r0',lastStatus:'running'},
    {id:'small-w4-r0',interruption:{reason:'shutdown'}}];
  const before=JSON.stringify(cases);
  const queue=createExperimentQueue({families:['small'],widths:[1,2,4,8],repeats:2,excludedCases:['small-w8-r1']},cases);
  assert.deepEqual(queue.map(c=>c.id),['small-w8-r0','small-w4-r1','small-w2-r1','small-w1-r1']);
  assert.equal(JSON.stringify(cases),before);
});

test('explicit setup recovery retries only failures before a model run exists',()=>{
  const cases=[{id:'small-w1-r0',finishedAt:'done',error:'git add failed'},
    {id:'small-w2-r0',finishedAt:'done',error:'model failed',runId:'real-run'}];
  assert.deepEqual(createExperimentQueue({families:['small'],widths:[1,2],repeats:1,retrySetup:true},cases).map(c=>c.id),['small-w1-r0']);
});

test('granularity quality gate accepts full correct outputs and rejects one defective module',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'granularity-gate-'));await mkdir(path.join(root,'lib'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const sources=[
    's=>s.trim()', 's=>s.toLowerCase()', 's=>s.toUpperCase()', "s=>s.trim().replace(/\\s+/g,' ')",
    "s=>s.trim().toLowerCase().replace(/\\s+/g,'-')", "s=>s.replace(/-([a-z])/g,(_,c)=>c.toUpperCase())",
    "([s,n])=>[...s].slice(0,Math.max(0,n)).join('')", "s=>s.split(/\\r?\\n/).filter(l=>l.trim()).length"
  ];
  for(const[i,s]of sources.entries())await writeFile(path.join(root,'lib',`part${i}.mjs`),'export default '+s+';\n');
  assert.equal((await verifyFixture(root,'small')).ok,true);
  await writeFile(path.join(root,'lib','part6.mjs'),"export default ([s,n])=>s.slice(0,n);\n");
  const bad=await verifyFixture(root,'small');assert.equal(bad.ok,false);assert.equal(bad.passed,7);assert.equal(bad.results[6].ok,false);
});

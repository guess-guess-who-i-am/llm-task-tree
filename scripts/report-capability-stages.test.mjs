import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
test('stage report includes the current coordinator final review and scope diagnostics',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'review-accounting-test-'));
  const file=path.join(root,'sample.json');
  await writeFile(file,JSON.stringify({sourceUnchanged:true,cases:[{
    id:'parallel',status:'completed',quality:{ok:true},run:{},parallelRun:{events:[
      {type:'final_review_timing',role:'review',attempt:1,status:'completed',timing:{totalMs:2000,rounds:[{model:'same',totalMs:1800,tokenUsage:{inputTokens:10,outputTokens:2,totalTokens:12}}]}},
      {type:'final_review_timing',role:'review-scope',reason:'whole-node'},
      {type:'final_review_timing',role:'review-stage',operation:'prepare',durationMs:10}
    ]}
  }]}));
  await promisify(execFile)(process.execPath,[path.join(import.meta.dirname,'report-capability-stages.mjs'),file]);
  const result=JSON.parse(await readFile(path.join(root,'sample.stages.json'),'utf8'));
  assert.equal(result.cases[0].parentChecks.length,1);
  assert.equal(result.cases[0].parentChecks[0].totalMs,2000);
  assert.equal(result.cases[0].parentChecks[0].rounds,1);
  assert.equal(result.cases[0].parentCheckScope[0].reason,'whole-node');
  assert.equal(result.cases[0].integrationFunctions[0].operation,'prepare');
  assert.equal(result.cases[0].tokens.totalTokens,12);
});

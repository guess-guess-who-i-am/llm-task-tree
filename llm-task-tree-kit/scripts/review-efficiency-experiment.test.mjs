import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {diagnosticVerdict} from './audit-review-efficiency.mjs';
import {fingerprint} from './benchmark-review-efficiency.mjs';
import {classifyFailure,summarizeRepeat,providerTokens} from './review-efficiency-metrics.mjs';
const exec=promisify(execFile);
test('importing fixture helpers never starts a CLI experiment',async()=>{
 const r=await exec(process.execPath,['--input-type=module','-e',"process.argv.push('--live');await import('./scripts/benchmark-review-efficiency.mjs');console.log('import-only');"]);
 assert.equal(r.stdout.trim(),'import-only');
});
test('importing packet helpers never starts a CLI experiment',async()=>{
 const r=await exec(process.execPath,['--input-type=module','-e',"process.argv.push('--live');await import('./scripts/benchmark-review-evidence-packet.mjs');console.log('import-only');"]);
 assert.equal(r.stdout.trim(),'import-only');
});
test('diagnostic extraction distinguishes JSON verdict from narration without accepting trailing contradictions',()=>{
 assert.equal(diagnosticVerdict('我先核对。{"verdict":"failed","reason":"缺失upper","evidence":["{nested}"]}').verdict,'failed');
 assert.equal(diagnosticVerdict('```json\n{"verdict":"pass","reason":"通过"}\n```').verdict,'pass');
 assert.equal(diagnosticVerdict('{"verdict":"pass","reason":"通过"}但是失败了'),undefined);
 assert.equal(diagnosticVerdict('{"verdict":"pass或failed","reason":"模板"}'),undefined);
});
test('evidence fingerprints bind goal, source, tests, tree and runtime',()=>{
 const input={goal:'lower转小写',code:'s=>s.toLowerCase()',testSource:'assert lower',tree:'实现正确'};
 const key=fingerprint(input);
 assert.equal(fingerprint({...input}),key);
 for(const field of Object.keys(input))assert.notEqual(fingerprint({...input,[field]:input[field]+' changed'}),key,field);
});
test('local capacity failure is not reported as an upstream failure',()=>{
 assert.equal(classifyFailure({status:'failed',error:'当前请求超过上下文容量'}),'local-context-capacity');
 assert.equal(classifyFailure({status:'failed',error:'HTTP 502'}),'transport-or-upstream');
 assert.equal(classifyFailure({status:'running'}),'pending');
});
test('matched comparisons keep failed cases visible and count only supplied token usage',()=>{
 const baseline={id:'full',method:'full-agent',fixtureId:'one',status:'completed',unchanged:true,expected:'pass',finalOutput:'{"verdict":"pass","reason":"符合目标"}',wallMs:100,timing:{rounds:[{tokenUsage:{totalTokens:80}},{tokenUsage:{totalTokens:20}}]}};
 const candidate={...baseline,id:'packet',method:'packet',wallMs:50,timing:{rounds:[{tokenUsage:{totalTokens:40}}]}};
 const failed={...candidate,id:'failed',fixtureId:'two',status:'failed',error:'上下文容量',finalOutput:''};
 const r=summarizeRepeat({cases:[baseline,candidate,failed]});
 assert.equal(r.pairedCorrect,1);assert.equal(r.medianWallRatio,.5);assert.equal(r.medianTokenRatio,.4);
 assert.equal(r.summary.find(r=>r.method==='packet').incomplete,1);
 assert.equal(providerTokens({timing:{rounds:[{}]}}),null);
});

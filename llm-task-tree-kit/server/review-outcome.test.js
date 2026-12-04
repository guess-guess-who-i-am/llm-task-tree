import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCompletionReview,buildCompletionReviewPrompt} from './node-completion-review.js';
import {runReviewRepairCycle} from './review-repair-cycle.js';

test('explicitly verified goal and solely nonblocking findings do not create a repair',async()=>{
 const review=parseCompletionReview(JSON.stringify({verdict:'failed',goalSatisfied:true,reason:'核心加法已核验，可选附录缺失',evidence:['原接口2+3=5'],issues:[{id:'A',problem:'可选附录',blocking:false}]}));
 assert.equal(review.verdict,'pass');assert.deepEqual(review.issues,[]);assert.equal(review.advisories[0].id,'A');
 let repairs=0;await runReviewRepairCycle({candidatePath:'/candidate',review:async()=>review,repair:async()=>repairs++});assert.equal(repairs,0);
});
test('nonblocking finding alone never proves an unknown goal complete',()=>{
 assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'failed',reason:'尚未验证主功能',issues:[{id:'A',problem:'可选附录',blocking:false}],evidence:['只看过附录']})),{code:'COMPLETION_REVIEW_FAILED'});
});
test('an explicit unmet goal cannot be hidden behind a pass verdict',()=>{
 assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'pass',goalSatisfied:false,reason:'主功能还没做',evidence:['只有研究报告']})),{code:'COMPLETION_REVIEW_FAILED'});
});
test('positive goal claim cannot repair an absent reason or empty evidence',()=>{
 for(const extra of [{evidence:['验证通过']},{reason:'可选附录',evidence:[]}])
 assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'failed',goalSatisfied:true,issues:[{id:'A',problem:'附录',blocking:false}],...extra})),{code:'COMPLETION_REVIEW_FAILED'});
});
test('real defects stay blocking alongside optional suggestions',()=>{
 const r=parseCompletionReview(JSON.stringify({verdict:'failed',goalSatisfied:false,reason:'接口错误',issues:[{id:'R',problem:'原接口返回0',blocking:true},{id:'A',problem:'可选附录',blocking:false}],evidence:['实际0应为5']}));
 assert.deepEqual(r.issues.map(i=>i.id),['R']);assert.equal(r.verdict,'failed');assert.equal(r.advisories[0].id,'A');
});
test('environment or maintenance failure cannot become pass from a positive goal claim',()=>{
 for(const failureCategory of ['hook-execution','task-tree-maintenance','model-gateway'])
 assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'failed',failureCategory,goalSatisfied:true,reason:'未能完成检查',issues:[{id:'A',problem:'附录',blocking:false}],evidence:['工具失败']})),{code:'COMPLETION_REVIEW_FAILED'});
});
test('repair handoff keeps prior advice, dependencies and observed delta without treating it as proof',()=>{
 const p=buildCompletionReviewPrompt('用户目标',{previousReview:{reason:'修接口',issues:[{id:'R',problem:'错误'}],evidence:['接口返回0'],advisories:[{id:'A',problem:'可选附录'}],dependencyScope:{complete:true,files:['api.js','test.js']},repairDelta:{known:true,changedFiles:['api.js']}}});
 assert.match(p,/"advisories"/);assert.match(p,/"dependencyScope"/);assert.match(p,/"repairDelta"/);assert.match(p,/不是当前完成证明/);
});
test('cycle forwards exact changed paths and repair evidence to the recheck',async()=>{
 let checked=0;const first={verdict:'failed',reason:'返回错误',issues:[{id:'R',problem:'返回0'}],advisories:[{id:'A',problem:'可选附录'}]};
 const result=await runReviewRepairCycle({candidatePath:'/candidate',review:async(_attempt,previous)=>{if(!checked++)return first;assert.deepEqual(previous.repairDelta,{known:true,changedFiles:['api.js']});assert.equal(previous.advisories[0].id,'A');return {verdict:'pass',reason:'当前接口正确'};},repair:async()=>({changedFiles:['api.js','api.js'],output:'真实修复并测试'})});
 assert.equal(result.verdict,'pass');
});

test('branch validation, integrated usability and repair recheck have distinct roles without checksum ceremonies',async()=>{
 const p=buildCompletionReviewPrompt('用户要可用功能');
 assert.match(p,/最终检查关注用户入口和跨分支衔接/);
 assert.match(p,/不逐支重审/);
 assert.match(p,/不自行增加功能、文献数量、覆盖率或完备性要求/);
 assert.match(p,/只判断用户当前要求的核心目标和明确交付/);
 const {buildWorkerPrompt}=await import('./codex-coordinator.js');
 const w=buildWorkerPrompt({taskId:'part',nodeId:'ROOT',title:'分支功能',instruction:'实现本分支功能',writeSet:[],dependsOn:[],acceptanceCriteria:['该入口可用']});
 assert.match(w,/分支自检只负责本分支/);
 assert.match(w,/不替代最终验收.*不重新验收整个任务/);
 assert.match(w,/直接消费者/);
});

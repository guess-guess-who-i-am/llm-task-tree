import test from 'node:test';
import assert from 'node:assert/strict';
import {runReviewRepairCycle} from './review-repair-cycle.js';
import {buildCompletionReviewPrompt,buildReviewRepairPrompt,parseCompletionReview} from './node-completion-review.js';

test('review reports defects; execution repairs preserved candidate then a fresh review accepts',async()=>{
  const events=[];let version=0;
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>{events.push('review');return version?{verdict:'pass',reason:'verified'}:{verdict:'failed',reason:'broken',issues:[{id:'A',problem:'fix A'}]};},
    repair:async details=>{events.push('execute');assert.equal(details.candidatePath,'/candidate');assert.equal(details.review.issues[0].id,'A');version++;},
    commit:async()=>{events.push('commit');return String(version);},fingerprint:async()=>String(version)});
  assert.equal(result.verdict,'pass');assert.deepEqual(events,['review','execute','commit','review']);
});
test('no progress, repeated defects and abort preserve candidate instead of an unbounded repair loop',async()=>{
  let repairs=0;
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>({verdict:'failed',reason:'broken',issues:[{id:'R',problem:'actual defect'}]}),repair:async()=>{repairs++;},commit:async()=>{},fingerprint:async()=> 'unchanged'}),e=>e.code==='COMPLETION_REVIEW_FAILED'&&e.workspacePath==='/candidate'&&e.review.repairStatus==='no-progress');
  assert.equal(repairs,1);
  let revision=0;
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>({verdict:'failed',reason:'broken',issues:[{id:'R',problem:'actual defect'}]}),repair:async()=>{revision++;},commit:async()=>{},fingerprint:async()=>revision}),e=>e.review.repairStatus==='exhausted');
  assert.equal(revision,3);
  const controller=new AbortController();controller.abort();
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',signal:controller.signal,review:async()=>assert.fail(),repair:async()=>assert.fail()}),e=>e.name==='AbortError'&&e.workspacePath==='/candidate');
});
test('transport interruption is not routed as a product defect',async()=>{
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>{throw Object.assign(new Error('offline'),{code:'MODEL_REQUEST_EXHAUSTED'});},repair:async()=>assert.fail()}),/offline/);
});
test('repair interruption retains its execution owner and underlying failure classification',async()=>{
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>({verdict:'failed',reason:'broken',issues:[{id:'R',problem:'actual defect'}]}),
    repair:async()=>{throw Object.assign(new Error('offline'),{code:'MODEL_REQUEST_EXHAUSTED',failureCategory:'model-gateway'});}}),
    error=>error.stage==='execution-repair'&&error.code==='MODEL_REQUEST_EXHAUSTED'&&error.failureCategory==='model-gateway');
});
test('new review contract forbids self repair and supplies actionable handback',()=>{
  const prompt=buildCompletionReviewPrompt('goal');
  assert.match(prompt,/只读/);assert.doesNotMatch(prompt,/有缺陷就修复|先更新必要字段/);
  assert.match(buildReviewRepairPrompt({objective:'goal',review:{verdict:'failed',reason:'bad',issues:[{id:'A',problem:'bad output'}]},attempt:1}),/执行阶段|原执行者/);
  assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'pass',reason:'ok',issues:[{id:'A',problem:'still broken'}]})),{code:'COMPLETION_REVIEW_FAILED'});
  assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'failed',reason:'bad',issues:[{id:'A'}]})),{code:'COMPLETION_REVIEW_FAILED'});
});

test('test failures are returned to the original executor instead of being marked non-repairable',async()=>{
  let repaired=false;
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>repaired?{verdict:'pass',reason:'unittest通过'}:{verdict:'failed',reason:'统一 unittest 失败',failureCategory:'product-rejected',issues:[{id:'tests',problem:'unittest: 50 tests, 1 failure, 1 error',files:['runtime/background_bash.py','tests/test_background_bash.py'],acceptanceCriteria:'统一 unittest 退出码为0'}]},
    repair:async()=>{repaired=true;},commit:async()=>{},fingerprint:async()=>String(repaired)});
  assert.equal(result.verdict,'pass');
  assert.match(buildReviewRepairPrompt({objective:'修复后台 Bash',attempt:1,review:{reason:'unittest失败',issues:[{id:'tests',problem:'unittest失败'}]}}),/unittest.*pytest|统一测试/);
});


test('failure without an actionable finding never starts speculative product repair',async()=>{
  let repairs=0;
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>({verdict:'failed',reason:'检查回复未完成',failureCategory:'review-format'}),
    repair:async()=>{repairs++;}}),error=>error.review.repairStatus==='no-actionable-issues');
  assert.equal(repairs,0);
});

test('structured maintenance remains repairable even without product issues',async()=>{
  let repairs=0;
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>repairs?{verdict:'pass',reason:'维护通过'}:{verdict:'failed',reason:'TREE_NOT_UPDATED',failureCategory:'task-tree-maintenance',maintenanceIssues:['TREE_NOT_UPDATED']},
    repair:async()=>{repairs++;}});
  assert.equal(result.verdict,'pass');assert.equal(repairs,1);
});


test('explicit infrastructure and review failures cannot route speculative issues to execution',async()=>{
  for(const category of ['model-quota','review-format','review-interrupted','model-context','workspace-storage']){
    let repairs=0;
    await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',
      review:async()=>({verdict:'failed',reason:'检查未完成',failureCategory:category,issues:[{id:'speculative',problem:'不能证明存在业务错误'}]}),
      repair:async()=>{repairs++;}}),error=>error.review.repairStatus==='not-repairable');
    assert.equal(repairs,0,category);
  }
});

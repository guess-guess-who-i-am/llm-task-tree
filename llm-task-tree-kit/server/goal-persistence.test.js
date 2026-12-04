import test from 'node:test';
import assert from 'node:assert/strict';
import {runReviewRepairCycle} from './review-repair-cycle.js';
import {completionReviewFailure} from './node-completion-review.js';

const finding=id=>({verdict:'failed',reason:`用户入口仍缺 ${id}`,issues:[{id,problem:`实现 ${id}`,files:[`${id}.js`],acceptanceCriteria:`入口实际提供 ${id}`}]});

test('six real defects can be fixed without a three-repair task cap',async()=>{
  let fixed=0;
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>fixed===6?{verdict:'pass',reason:'入口实测通过'}:finding(`R${fixed}`),
    repair:async()=>{fixed++;return {output:`修复第 ${fixed} 个实际缺口`};},fingerprint:async()=>String(fixed)});
  assert.equal(result.verdict,'pass');assert.equal(fixed,6);
});

test('same difficult defect can change approaches and succeed after more than five attempts',async()=>{
  let tries=0;const feedback=[];
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>tries===7?{verdict:'pass',reason:'原入口行为正确'}:finding('R1'),
    repair:async({review})=>{feedback.push(review.repairHistory);tries++;return {output:`实际路线 ${tries} 的证据`};},
    fingerprint:async()=>String(tries)});
  assert.equal(result.verdict,'pass');assert.equal(tries,7);
  assert.equal(feedback[3].length,3);
});

test('unchanged research feedback continues until new goal evidence changes the candidate fingerprint',async()=>{
  let tries=0;
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>tries===3?{verdict:'pass',reason:'第三种分析方法完成真实论证'}:finding('R1'),
    repair:async()=>{tries++;return {output:`路线 ${tries} 的只读调查`};},fingerprint:async()=> tries===3?'verified-new-proof':'same'});
  assert.equal(result.verdict,'pass');assert.equal(tries,3);
});

test('execution-confirmed blocker after five actual attempts retains history without claiming completion',async()=>{
  let tries=0;
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>finding('R1'),
    repair:async()=>{tries++;if(tries===5)throw completionReviewFailure({verdict:'blocked',recoveryVerified:true,reason:'实际路线 5 核查后确认必要外部条件仍缺失',evidence:['明确来源回执已保存'],repairStatus:'blocked'});
      return {output:`已实际尝试路线 ${tries}`};},fingerprint:async()=>String(tries)}),error=>{
    assert.equal(error.review.repairStatus,'blocked');
    assert.equal(error.review.repairHistory.length,5);
    assert.match(error.message,/5.*仍缺失/);
    assert.match(error.message,/路线 5/);
    return true;
  });
  assert.equal(tries,5);
});

test('an initial reviewer blocker returns once to execution to verify remaining routes, rather than stopping unattempted',async()=>{
  let executed=0;
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>({verdict:'blocked',reason:'当前目录无必要输入',evidence:['当前候选未见原始数据']}),
    repair:async({review})=>{
      executed++;assert.match(review.issues[0].problem,/必要输入/);
      throw completionReviewFailure({verdict:'blocked',recoveryVerified:true,reason:'五种不同合法方案均核查后仍缺必要输入',evidence:['本地、原来源、合法替代核查回执已保存']});
    }}),e=>e.review.reason.includes('五种不同合法方案'));
  assert.equal(executed,1);
});

test('repeated maintenance feedback still permits a sixth successful repair with no numeric cutoff',async()=>{
  let attempts=0;
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>attempts===6?{verdict:'pass',reason:'真实维护问题已解决'}:{verdict:'failed',reason:'相同维护缺口未消除',failureCategory:'task-tree-maintenance',issues:[],maintenanceIssues:['TREE_NOT_UPDATED']},
    repair:async({review})=>{assert.equal(review.repeatedGoalFailures,attempts);attempts++;}});
  assert.equal(result.verdict,'pass');assert.equal(attempts,6);
});

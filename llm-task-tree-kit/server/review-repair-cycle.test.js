import test from 'node:test';
import assert from 'node:assert/strict';
import {runReviewRepairCycle} from './review-repair-cycle.js';
import {buildCompletionReviewPrompt,buildReviewRepairPrompt,parseCompletionReview,completionReviewInterruption} from './node-completion-review.js';

test('review reports defects; execution repairs preserved candidate then a fresh review accepts',async()=>{
  const events=[];let version=0;
  const result=await runReviewRepairCycle({candidatePath:'/candidate',
    review:async()=>{events.push('review');return version?{verdict:'pass',reason:'verified'}:{verdict:'failed',reason:'broken',issues:[{id:'A',problem:'fix A'}]};},
    repair:async details=>{events.push('execute');assert.equal(details.candidatePath,'/candidate');assert.equal(details.review.issues[0].id,'A');version++;},
    commit:async()=>{events.push('commit');return String(version);},fingerprint:async()=>String(version)});
  assert.equal(result.verdict,'pass');assert.deepEqual(events,['review','execute','commit','review']);
});
test('an identical no-op retains findings for a different execution attempt without another checker',async()=>{
  let repairs=0,reviews=0;const running=new AbortController();
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',signal:running.signal,
    review:async()=>{reviews++;return {verdict:'failed',reason:'broken',issues:[{id:'R',problem:'actual defect'}]};},
    repair:async({review})=>{assert.equal(review.repeatedGoalFailures,repairs);if(repairs){assert.equal(review.repairStatus,'no-progress');assert.match(review.solution,/换可检验解法/);}repairs++;if(repairs===3)running.abort();return {output:`实际调查方法${repairs}，仍未解决`};},
    fingerprint:async()=> 'unchanged'}),e=>e.name==='AbortError'&&e.workspacePath==='/candidate');
  assert.equal(repairs,3);
  assert.equal(reviews,1,'unchanged candidate does not buy another independent checker');
  const controller=new AbortController();controller.abort();
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',signal:controller.signal,review:async()=>assert.fail(),repair:async()=>assert.fail()}),e=>e.name==='AbortError'&&e.workspacePath==='/candidate');
});

test('real repair progress has no retry-count cutoff',async()=>{
 let version=0;
 const result=await runReviewRepairCycle({candidatePath:'/candidate',
  review:async()=>version===9?{verdict:'pass',reason:'全部子问题解决'}:{verdict:'failed',reason:'仍有目标缺口',issues:[{id:'R',problem:'实际功能缺口'}]},
  repair:async()=>{version++;return {output:`已解决第${version}个不同子问题`};},fingerprint:async()=>String(version)});
 assert.equal(version,9);assert.equal(result.verdict,'pass');
});

test('alternating rejected products skips repeat checkers and can recover with a new real solution',async()=>{
 let version=0,repairs=0,reviews=0;const controller=new AbortController();
 const result=await runReviewRepairCycle({candidatePath:'/candidate',signal:controller.signal,
  review:async()=>{reviews++;return version===2?{verdict:'pass',reason:'两个功能均已完成'}:{verdict:'failed',reason:`已确认版本${version}仍有缺陷`,issues:[{id:'R',problem:'必须同时完成两个功能'}]};},
  repair:async({review})=>{repairs++;version=repairs===3?2:1-version;if(repairs===3)assert.equal(review.repairStatus,'no-progress');return {output:`切换到版本${version}`};},
  fingerprint:async()=>String(version)});
 assert.equal(result.verdict,'pass');assert.equal(repairs,3);
 assert.equal(reviews,3,'仅核对0、1和新解法2，不重验已否定的0');
});
test('transport interruption is not routed as a product defect',async()=>{
  await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>{throw Object.assign(new Error('offline'),{code:'MODEL_REQUEST_EXHAUSTED'});},repair:async()=>assert.fail()}),/offline/);
});
test('a reviewer prerequisite finding returns to execution for goal assessment and different recovery methods',async()=>{
 let reviews=0,repairs=0,version=0;
 const result=await runReviewRepairCycle({candidatePath:'/candidate',
  review:async()=>{reviews++;return version?{verdict:'pass',reason:'合法等价交付已验证'}:{verdict:'blocked',reason:'原公开接口403',evidence:['实际取证403']};},
  repair:async({review})=>{repairs++;assert.equal(review.verdict,'failed');assert.equal(review.failureCategory,'prerequisite-recovery');
   assert.match(review.issues[0].problem,/403/);assert.match(review.solution,/五种|绕过/);version++;return {output:'核实官方公开替代接口完成交付'};},
  fingerprint:async()=>String(version)});
 assert.equal(result.verdict,'pass');assert.equal(repairs,1);assert.equal(reviews,2);
});
test('a verified executor blocker remains retained and is not converted into a fabricated fix',async()=>{
 const blocked=Object.assign(new Error('五种合法方案均已实测不可用'),{code:'COMPLETION_REVIEW_FAILED',recoveryVerified:true,review:{verdict:'blocked',attempts:[1,2,3,4,5]}});
 await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',review:async()=>({verdict:'blocked',reason:'必要授权缺少',evidence:['未取得授权']}),
  repair:async()=>{throw blocked;}}),e=>e===blocked&&e.retainedWorkspaces.some(w=>w.workspacePath==='/candidate'));
});
test('an executor blocker without verified recovery returns to execution, not to another reviewer',async()=>{
 let repairs=0,reviews=0,version=0;
 const result=await runReviewRepairCycle({candidatePath:'/candidate',
  review:async()=>{reviews++;return version?{verdict:'pass',reason:'替代来源已核实且入口可用'}:{verdict:'failed',reason:'核心功能缺少输入',issues:[{id:'R',problem:'查找可用的真实输入'}]};},
  repair:async({review})=>{if(++repairs===1)throw Object.assign(new Error('当前目录没找到，所以受阻'),{review:{verdict:'blocked',reason:'当前目录没找到'}});
    assert.match(review.solution,/继续|五种/);version=1;return {output:'定位原来源完成交付'};},
  fingerprint:async()=>String(version)});
 assert.equal(result.verdict,'pass');assert.equal(repairs,2);assert.equal(reviews,2);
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

test('six identical empty repairs do not force a stop before researched alternatives can produce a real fix',async()=>{
 let repairs=0,reviews=0,version=0;
 const result=await runReviewRepairCycle({candidatePath:'/candidate',signal:AbortSignal.timeout(2000),
  review:async()=>{reviews++;return version?{verdict:'pass',reason:'实际修复已验证'}:{verdict:'failed',reason:'核心功能未实现',issues:[{id:'R',problem:'真实缺陷'}]};},
  repair:async({review})=>{repairs++;if(repairs>2)assert.match(review.solution,/不重复失败路线/);if(repairs===7)version=1;return {output:'未产生修复变化'};},
  fingerprint:async()=>String(version)});
 assert.equal(result.verdict,'pass');assert.equal(repairs,7);assert.equal(reviews,2,'unchanged evidence never buys duplicate independent reviews');
});
test('user cancellation interrupts repeated empty repairs immediately',async()=>{
 const controller=new AbortController();let repairs=0;
 await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',signal:controller.signal,
  review:async()=>({verdict:'failed',reason:'未完成',issues:[{id:'R',problem:'真实缺陷'}]}),
  repair:async()=>{if(++repairs===3)controller.abort();return {output:'未变化'};},fingerprint:async()=> 'same'}),e=>e.name==='AbortError');
 assert.equal(repairs,3);
});

// A terminal execution finding has already investigated the prerequisite.
test('an already confirmed executor blocker does not buy another recovery agent',async()=>{
 let repairs=0;
 await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',
  review:async()=>({verdict:'blocked',reason:'必要服务实际拒绝连接且无合法替代输入',evidence:['ECONNREFUSED'],recoveryVerified:true}),
  repair:async()=>{repairs++;assert.fail('do not reinvestigate the confirmed external condition');}}),
  e=>e.review?.verdict==='blocked'&&e.workspacePath==='/candidate');
 assert.equal(repairs,0);
});


test('review capability absence requests evidence once and never reassigns a fictitious product defect',async()=>{
 let repairs=0,reviews=0;
 await assert.rejects(runReviewRepairCycle({candidatePath:'/candidate',
  review:async()=>{reviews++;return {verdict:'blocked',blockedBy:'review-capability',reason:'验收命令不可用且缺少入口回执',evidence:['宿主未注册验证工具']};},
  repair:async({review})=>{repairs++;assert.equal(review.failureCategory,'verification-recovery');assert.match(review.issues[0].acceptanceCriteria,/验证|回执/);return {output:'现有文件正确，未能取得新回执',changedFiles:[]};},
  fingerprint:async()=> 'same'}),e=>e.review?.failureCategory==='review-capability'&&e.review?.repairStatus==='evidence-unavailable');
 assert.equal(repairs,1);assert.equal(reviews,1,'no new evidence cannot justify another reviewer');
});

test('review capability recovery with new evidence can pass without changing business files',async()=>{
 let repairs=0,version=0;
 const result=await runReviewRepairCycle({candidatePath:'/candidate',
  review:async()=>version?{verdict:'pass',reason:'真实验证足够'}:{verdict:'blocked',blockedBy:'review-capability',reason:'需要真实入口验证',evidence:['无独立命令能力']},
  repair:async({review})=>{assert.equal(review.failureCategory,'verification-recovery');repairs++;version++;return {verificationReceipt:[{ok:true}],changedFiles:[]};},fingerprint:async()=>String(version)});
 assert.equal(result.verdict,'pass');assert.equal(repairs,1);
});

test('a host sandbox exception also routes to targeted execution evidence instead of a product failure',async()=>{
 let ready=false,repairs=0;
 const result=await runReviewRepairCycle({candidatePath:'/candidate',review:async()=>{
  if(!ready)throw Object.assign(new Error('sandbox unavailable'),{code:'REVIEW_SANDBOX_UNAVAILABLE'});
  return {verdict:'pass',reason:'执行原始回执已核实'};
 },repair:async({review})=>{repairs++;assert.equal(review.failureCategory,'verification-recovery');ready=true;return {changedFiles:[]};},fingerprint:async()=>String(ready)});
 assert.equal(result.verdict,'pass');assert.equal(repairs,1);
});

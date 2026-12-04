import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCompletionReview,completionReviewFailure,completionReviewInterruption,unfinalizedReviewFeedback,buildCompletionReviewPrompt,COMPLETION_REVIEW_TOOL,WORKER_RESULT_SCHEMA} from './node-completion-review.js';
import {modelHttpError} from './model-context-error.js';
const verdict={verdict:'pass',goalSatisfied:true,reason:'真实验收通过',evidence:['测试已执行']};
test('verified merge blockers retain their category and recovery evidence through review wrappers',()=>{
 const cause=Object.assign(new Error('两边业务定义互斥，需确认字段定义'),{
   code:'MERGE_CONFLICT_BLOCKED',failureCategory:'merge-blocked',stage:'merge-conflict',workspacePath:'/retained-candidate'
 });
 assert.equal(completionReviewInterruption(cause),cause);
 assert.equal(completionReviewInterruption(cause).code,'MERGE_CONFLICT_BLOCKED');
});
test('HTTP quota rejection survives runtime serialization and reports a pending review, not defective delivery',()=>{
 const cause=modelHttpError(403,'glm-5.3',JSON.stringify({error:{code:'insufficient_user_quota',message:'Not enough quota to pre-consume for this request'}}));
 assert.equal(cause.httpStatus,403);
 assert.equal(cause.providerFailureKind,'quota');
 const error=completionReviewInterruption(cause);
 assert.equal(error.review.failureCategory,'model-quota');
 assert.equal(error.review.causeCode,'MODEL_PROVIDER_UNAVAILABLE');
 assert.match(error.review.rootCause,/额度|余额/);
 assert.match(error.review.solution,/续.*验收|继续.*验收/);
 assert.doesNotMatch(error.message,/底层根因未确认|验收未通过/);
 const legacy=completionReviewInterruption(new Error('模型 HTTP 403（glm-5.3）: {"error":{"code":"insufficient_user_quota"}}'));
 assert.equal(legacy.review.failureCategory,'model-quota','persisted legacy errors are still diagnosable');
});
test('review acceptance follows the requested artifact instead of inventing a running business-service requirement',()=>{
 const prompt=buildCompletionReviewPrompt('目标：在医生节点中解释入组流程，不更改业务功能');
 assert.match(prompt,/用户核心目标未完成/);
 assert.match(prompt,/不改变结果用途时，判pass并写advisories/);
 assert.match(prompt,/不为版本、哈希、依赖清单、案例或可选附件额外取证/);
 assert.match(prompt,/inputPaths.*精确项目相对路径/);
});
test('dependency inventory is optional for older reviewers and complete for new declarations',()=>{
 const schema=COMPLETION_REVIEW_TOOL.function.parameters;
 assert.ok(!schema.required.includes('dependencyScope'));
 assert.deepEqual(schema.properties.dependencyScope.required,['complete','files']);
 assert.equal(schema.properties.dependencyScope.properties.complete.type,'boolean');
 const receipt={...verdict,dependencyScope:{complete:true,files:['docs/report.md','src/auth']}};
 assert.deepEqual(parseCompletionReview(JSON.stringify(receipt)),receipt);
 assert.deepEqual(parseCompletionReview(JSON.stringify(verdict)),verdict);
});
test('worker and final-review outputs have no character caps or host-derived file inventories',()=>{
 const worker=WORKER_RESULT_SCHEMA.properties;
 assert.equal(worker.evidence.maxLength,undefined);
 assert.equal(worker.changedFiles,undefined);
 assert.equal(worker.affectedNodes,undefined);
 const review=COMPLETION_REVIEW_TOOL.function.parameters.properties;
 assert.equal(review.reason.maxLength,undefined);
 assert.equal(review.evidence.maxItems,3);
 assert.equal(review.evidence.items.maxLength,undefined);
 assert.equal(review.rootCause.maxLength,undefined);
 assert.equal(review.caseStudy.maxLength,undefined);
 assert.equal(review.solution.maxLength,undefined);
 assert.ok(review.advisories);
 assert.ok(review.issues.description.includes('实质阻断'));
 const prompt=buildCompletionReviewPrompt('目标：验证行为');
 assert.match(prompt,/软件行为改动只验证相关行为/);
 assert.match(prompt,/完成后单独调用 completion_review_submit/);
 assert.doesNotMatch(prompt,/(?:只调用|只能调用) completion_review_submit/);
 assert.doesNotMatch(prompt,/防御性|执行者报告|完整差异|科普|one-shot/);
});
test('minor omissions and tree drift can pass with advisory while a real blocker remains failed',()=>{
 const advisory={verdict:'pass',goalSatisfied:true,reason:'核心目标已达到',evidence:['主要报告及要求的内容均存在'],advisories:[{id:'A1',problem:'一个非关键的来源附件没有复制到本工作区'}],treeState:{status:'minor_drift',reason:'辅助记录少一条来源路径'}};
 assert.deepEqual(parseCompletionReview(JSON.stringify(advisory)),advisory);
 const blocker={verdict:'failed',goalSatisfied:false,reason:'用户要求的核心结果缺少关键交付',issues:[{id:'B1',problem:'核心报告缺失',files:['docs/report.md'],acceptanceCriteria:'文件存在且包含结果'}],evidence:['目标路径不存在']};
 assert.deepEqual(parseCompletionReview(JSON.stringify(blocker)),blocker);
 const missingInput={verdict:'failed',goalSatisfied:false,reason:'来源输入未交接',issues:[{id:'B2',problem:'原文未交接',inputPaths:['intake/normalized/wechat']}],evidence:['候选未包含来源输入']};
 assert.deepEqual(parseCompletionReview(JSON.stringify(missingInput)),missingInput);
 assert.throws(()=>parseCompletionReview(JSON.stringify({...missingInput,issues:[{...missingInput.issues[0],inputPaths:'intake/normalized/wechat'}]})),{code:'COMPLETION_REVIEW_FAILED'});
 assert.throws(()=>parseCompletionReview(JSON.stringify({verdict:'failed',reason:'不完整',evidence:['缺少文件']})),error=>error.review.failureCategory==='review-format');
 assert.throws(()=>parseCompletionReview(JSON.stringify({...advisory,issues:[{id:'B1',problem:'blocking'}]})),{code:'COMPLETION_REVIEW_FAILED'});
 const message=completionReviewFailure(blocker).message;
 assert.match(message,/核心报告缺失/);
 assert.match(message,/候选成果已保留/);
 assert.doesNotMatch(message,/案例调查|权威资料|建议方案/);
});
test('maintenance and policy interruptions retain distinct categories, codes and original evidence',()=>{
 const original='TREE_NOT_UPDATED: 修改了一个文件但缺少状态更新';
 const cause=Object.assign(new Error(original),{code:'STOP_HOOK_BLOCKED',stage:'postflight',maintenanceOnly:true,maintenanceIssues:['TREE_NOT_UPDATED'],hookReports:[{event:'Stop',source:'project-hook',blocked:true}]});
 const error=completionReviewInterruption(cause);
 assert.equal(error.review.failureCategory,'task-tree-maintenance');
 assert.equal(error.review.causeCode,'STOP_HOOK_BLOCKED');
 assert.equal(error.review.stage,'postflight');
 assert.deepEqual(error.review.maintenanceIssues,['TREE_NOT_UPDATED']);
 assert.deepEqual(error.review.hookReports,cause.hookReports);
 assert.equal(error.review.evidence[0],original);
 assert.match(error.message,/任务树维护未完成/);
 assert.doesNotMatch(error.message,/检查修复失败|权威资料：未提供/);
 const policy=completionReviewInterruption(Object.assign(new Error('权限拒绝'),{code:'STOP_HOOK_BLOCKED',stage:'postflight',maintenanceOnly:false,nonMaintenanceBlockers:['policy-hook']}));
 assert.equal(policy.review.failureCategory,'hook-blocked');
 assert.match(policy.message,/Hook 阻塞/);
 assert.doesNotMatch(policy.review.rootCause,/维护.*未闭环/);
});
test('transport, Hook command and unknown interruptions do not become product rejection',()=>{
 for(const [code,category] of [['MODEL_HEADERS_TIMEOUT','model-response-timeout'],['HOOK_EXECUTION_FAILED','hook-execution'],['UNCLASSIFIED','review-interrupted']]){
  const error=completionReviewInterruption(Object.assign(new Error('原始失败'),{code,stage:'request'}));
  assert.equal(error.review.failureCategory,category);
  assert.equal(error.review.causeCode,code);
  assert.equal(error.review.evidence[0],'原始失败');
  assert.doesNotMatch(error.message,/检查修复失败/);
 }
});
test('a known postflight block reports its actual boundary instead of an unknown API cause',()=>{
 const cause=Object.assign(new Error('TREE_NOT_UPDATED'),{code:'STOP_HOOK_BLOCKED',stage:'postflight'});
 const error=completionReviewInterruption(cause);
 assert.equal(error.code,'COMPLETION_REVIEW_FAILED');
 assert.match(error.review.rootCause,/收尾 Hook/);
 assert.doesNotMatch(error.review.rootCause,/底层根因未确认/);
 assert.equal(error.cause,cause);
});
test('postflight error separates maintenance debt from unrelated Hook blocking',()=>{
 const maintenance=completionReviewInterruption(Object.assign(new Error('TREE_NOT_UPDATED'),{code:'STOP_HOOK_BLOCKED',maintenanceOnly:true,maintenanceIssues:['TREE_NOT_UPDATED']}));
 assert.match(maintenance.review.reason,/维护 Hook/);assert.match(maintenance.review.solution,/维护码/);
 const policy=completionReviewInterruption(Object.assign(new Error('权限策略阻止'),{code:'STOP_HOOK_BLOCKED',maintenanceOnly:false,nonMaintenanceBlockers:['global-hook']}));
 assert.match(policy.review.reason,/非维护 Hook/);assert.match(policy.review.solution,/权限/);assert.doesNotMatch(policy.review.reason,/TREE_NOT_UPDATED/);
});
test('a single complete JSON fence is transport formatting, not another model review',()=>{
 assert.deepEqual(parseCompletionReview('```json\n'+JSON.stringify(verdict)+'\n```'),verdict);
 const failed={...verdict,verdict:'failed',issues:[{id:'R',problem:'真实断言失败'}]};
 assert.deepEqual(parseCompletionReview('```\n'+JSON.stringify(failed)+'\n```'),failed);
});
test('contradictory narration, multiple verdicts and malformed fences remain rejected',()=>{
 for(const text of [
  '通过。'+JSON.stringify(verdict),
  '```json\n'+JSON.stringify(verdict)+'\n```\n但是失败',
  '```json\n'+JSON.stringify(verdict)+'\n```\n```json\n'+JSON.stringify(verdict)+'\n```',
  JSON.stringify(verdict)+JSON.stringify({...verdict,verdict:'failed'}),
  '```javascript\n'+JSON.stringify(verdict)+'\n```',
  '```json\n'+JSON.stringify(verdict)
 ])assert.throws(()=>parseCompletionReview(text),{code:'COMPLETION_REVIEW_FAILED'});
});
test('invalid output is preserved exactly for diagnosis, not silently accepted',()=>{
 const raw='全部23项通过。\n'+JSON.stringify(verdict);
 try {parseCompletionReview(raw);assert.fail('must reject narrative');}catch(error){assert.equal(error.review.rawOutput,raw);}
});
test('unfinalized handoff prose requests actual checking instead of fabricating a verdict',()=>{
 const text='##### 仍未解决\n\n1. 尚未完成真实验证。\n\n执行者工作已结束，结果待宿主整合验收。';
 const feedback=unfinalizedReviewFeedback(text);
 assert.match(feedback,/继续核查/);assert.match(feedback,/completion_review_submit/);
 assert.equal(unfinalizedReviewFeedback('仍未解决：需要继续实现。'),null);
});


test('checkout interruptions identify disk exhaustion and missing cwd without blaming deliverables',()=>{
  for(const [code,category,pattern] of [['ENOSPC','workspace-storage',/磁盘|空间/],['WORKSPACE_DIRECTORY_MISSING','workspace-unavailable',/工作区目录/]]){
    const cause=Object.assign(new Error('原工作区已保留'),{code,stage:'workspace-checkout'});
    const error=completionReviewInterruption(cause);
    assert.equal(error.review.failureCategory,category);
    assert.equal(error.review.causeCode,code);
    assert.match(error.review.rootCause,pattern);
    assert.doesNotMatch(error.review.rootCause,/底层根因未确认/);
    assert.match(error.review.solution,/续接/);
    assert.doesNotMatch(error.message,/验收发现阻断目标的问题/);
    assert.match(error.message,/发生环节/);
  }
});

// A child owns its delivery contract, not every outstanding parent defect.
// Original findings remain with the parent for the final aggregate review.
export function scopeRepairIssues(child, issues, requestedIds) {
  let related=issues;
  if(requestedIds!==undefined){
    if(!Array.isArray(requestedIds)||!requestedIds.length||requestedIds.some(id=>typeof id!=='string'||!issues.some(issue=>issue.id===id)))
      throw new Error('issueIds 必须引用本次返修中存在的问题');
    related=issues.filter(issue=>requestedIds.includes(issue.id));
  }else{
    const paths=[...(child.writeSet||[]),...(child.deliverables||[]).map(item=>item.path)].map(value=>value.split('*')[0].replace(/\/$/,''));
    const matches=issues.filter(issue=>(issue.files||[]).some(file=>paths.some(prefix=>prefix&&(file===prefix||file.startsWith(prefix+'/')))));
    if(matches.length)related=matches;
  }
  // The current instruction is already delivered separately. Copying it into
  // the finding makes every later subdivision inherit all previous plans.
  return related.map(issue=>({id:issue.id,problem:issue.problem,
    acceptanceCriteria:child.acceptanceCriteria?.length?child.acceptanceCriteria.join('；'):child.instruction,
    ...(issue.parentAcceptanceReference||issue.acceptanceCriteria?{parentAcceptanceReference:issue.parentAcceptanceReference||issue.acceptanceCriteria}:{}),
    ...(issue.inputPaths?.length?{inputPaths:issue.inputPaths}:{}),
    ...(child.deliverables?.length||child.writeSet?.length?{files:[...new Set([...(child.writeSet||[]),...(child.deliverables||[]).map(item=>item.path)])]}:{})}));
}

// Original instructions can contain constraints absent from a review finding.
// Keep them once as reference, separately from the current repair action. A
// system message survives context compaction without another summary request.
export function buildRepairTaskBaseline(run, owner, {contributors=[],ancestors=[]}={}) {
  const contract = {taskId:owner.taskId, originalRequirements:owner.instruction};
  const objective=run.objective||run.goal?.immediate;
  if(objective)contract.userObjective=objective;
  if(run.acceptanceCriteria?.length)contract.runAcceptanceCriteria=run.acceptanceCriteria;
  if (owner.acceptanceCriteria?.length) contract.acceptanceCriteria=owner.acceptanceCriteria;
  if (owner.deliverables?.length) contract.deliverables=owner.deliverables;
  const shared=[...new Set([run.sharedContract,owner.sharedContract]
    .filter(value=>typeof value==='string'&&value.trim()))];
  if (shared.length) contract.sharedContracts=shared;
  if (owner.taskFile) contract.taskFile=owner.taskFile;
  const ancestorReferences=[...new Map(ancestors.filter(job=>job.taskId!==owner.taskId).map(job=>[job.taskId,job])).values()];
  if(ancestorReferences.length)contract.ancestorContractReferences=ancestorReferences.map(job=>({taskId:job.taskId,originalRequirements:job.instruction,
    ...(job.acceptanceCriteria?.length?{acceptanceCriteria:job.acceptanceCriteria}:{}),
    ...(job.sharedContract?{sharedContract:job.sharedContract}:{}),...(job.taskFile?{taskFile:job.taskFile}:{})}));
  const related=[...new Map(contributors.filter(job=>job.taskId!==owner.taskId).map(job=>[job.taskId,job])).values()];
  if(related.length)contract.relatedTasks=related.map(job=>({taskId:job.taskId,originalRequirements:job.instruction,
    ...(job.acceptanceCriteria?.length?{acceptanceCriteria:job.acceptanceCriteria}:{}),
    ...(job.deliverables?.length?{deliverables:job.deliverables}:{}),
    ...(job.sharedContract?{sharedContract:job.sharedContract}:{}),...(job.taskFile?{taskFile:job.taskFile}:{})}));
  return [
    '【返修任务基线（约束参考）】',
    '本轮只执行当前明确的返修、补交或子分支范围；原任务用于核对目标、接口、禁止事项与完成依据，不是要求重做原项目，也不把历史执行步骤当成新的待办。最新用户要求优先；保留未受本次问题影响的已有成果和有效验证。',
    '以下原要求完整保留，不假定验收问题已包含全部限制；若需核对细节可读取原任务文件和当前产物。',
    'originalRequirements及祖先合同是分工者给出的范围，不自动等于用户禁止事项。局部分工限制阻止修复首个失败处时，使用task_tree_delivery_blocked的delegation-constraint回交上层核对；上层可在用户已授权范围内调整自己的分工限制，但不得绕过用户明确边界、放宽验收或把污染的盲测当独立验证。',
    '局部资料、工具或分支验收通过不能替代用户目标；跨分支问题由消费相关成果的交付负责人协调修复，相关原要求是接口与边界参考，不重复已经完成的调查。',
    ...(ancestorReferences.length?['祖先合同仅作当前子范围的约束参考；当前任务仍是顶层 originalRequirements 和自己的交付合同，只落实与本子范围有关的限制，不接手祖先全部待办、兄弟任务或整体验收。']:[]),
    JSON.stringify(contract)
  ].join('\n');
}

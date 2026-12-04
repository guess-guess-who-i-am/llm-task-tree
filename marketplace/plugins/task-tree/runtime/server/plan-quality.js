// The planner is asked for real, separable deliverables, but nothing checked
// whether a returned plan could actually be worked on. A job whose instruction
// is a topic ("研究一下 X"), or that only restates the parent objective, burns a
// full agent slot producing narration no downstream branch can consume. These
// checks are structural: they look at the declared contract, never at prose
// quality, so a legitimately open-ended investigation still passes as long as
// it declares what it will produce.
const TOPIC_ONLY = /^(?:请)?(?:研究|调研|了解|探索|分析|梳理|整理|看看|看一下|调查|收集|汇总|总结|review|research|explore|investigate|analy[sz]e)\s*(?:一下|下)?\s*[：:]?\s*.{0,40}$/;
const VAGUE_DELIVERABLE = /^(?:报告|文档|方案|结果|内容|资料|成果|分析|总结|说明|材料|output|report|document|result)$/;

const normalize = value => String(value || '').replace(/\s+/g, '').toLowerCase();

// A real work item names an artifact or an observable end state. Anything the
// host can verify must appear as a path, a tree node, or a testable criterion.
function isVerifiable(deliverables = [], acceptanceCriteria = []) {
  if (deliverables.some(item => item?.path && !VAGUE_DELIVERABLE.test(String(item.path).trim()))) return true;
  return acceptanceCriteria.some(text => {
    const value = String(text || '').trim();
    if (value.length < 6) return false;
    // A criterion that names a file, a command, or a measurable end state.
    return /[\/\\]|\.[a-z]{1,5}\b|\d|是否|能|可以|通过|等于|包含|显示|返回|输出|生成|保存|写入/i.test(value);
  });
}

// Returns problems instead of throwing: the caller decides whether one weak
// branch among many blocks the plan or only that branch.
//
// Severity matters. A branch that declares nothing checkable cannot be executed
// at all, so it blocks. Two branches naming the same file is normal here — this
// project merges them and resolves real conflicts — so it is only reported, and
// only when the plan claims they are independent.
export function auditPlanQuality(jobs = [], { objective = '', tolerate = false } = {}) {
  const problems = [];
  const objectiveText = normalize(objective);
  const declaredPaths = new Map();
  for (const job of jobs) {
    const instruction = String(job.instruction || '').trim();
    const acceptance = job.acceptanceCriteria || [];
    const deliverables = job.deliverables || [];

    if (TOPIC_ONLY.test(instruction) && !isVerifiable(deliverables, acceptance))
      problems.push({ taskId: job.taskId, code: 'PLAN_TOPIC_NOT_DELIVERABLE', severity: 'blocking',
        reason: '任务说明只是调研主题，没有声明可核对的产物或完成依据；执行者只能产出旁白。' });

    // A single-job plan legitimately covers the whole objective; only a split
    // that hands the unchanged objective to one branch is a non-split.
    if (objectiveText && jobs.length > 1 && normalize(instruction) === objectiveText)
      problems.push({ taskId: job.taskId, code: 'PLAN_RESTATES_OBJECTIVE', severity: 'blocking',
        reason: '任务说明与原目标完全相同，没有拆分出可独立完成的部分。' });

    if (deliverables.length && !isVerifiable(deliverables, acceptance))
      problems.push({ taskId: job.taskId, code: 'PLAN_UNVERIFIABLE_DELIVERABLE', severity: 'blocking',
        reason: `交付物名称过于笼统（${deliverables.map(item => item.path).join('、')}），无法核对是否真的产出。` });

    for (const item of deliverables) {
      const key = String(item.path || '').trim();
      if (!key) continue;
      const prior = declaredPaths.get(key);
      if (prior && prior !== job.taskId && item.mode === 'update' && !(job.dependsOn || []).includes(prior))
        problems.push({ taskId: job.taskId, code: 'PLAN_SHARED_DELIVERABLE', severity: 'advisory',
          reason: `与本轮 ${prior} 同时声明更新 ${key}，又没有声明依赖；若两支都整文件写入，后者会覆盖前者，建议改为分区修改或合并为一支。` });
      else if (!prior) declaredPaths.set(key, job.taskId);
    }
  }
  // One repair attempt is enough. After the planner has already been told what
  // was wrong, a second refusal only spends turns; the plan runs with the note
  // attached so the executor can still deliver something real.
  const settled = tolerate
    ? problems.map(item => (item.severity === 'blocking' ? { ...item, severity: 'advisory', tolerated: true } : item))
    : problems;
  return { ok: settled.every(item => item.severity !== 'blocking'), problems: settled };
}

// The planner has one repair attempt available without another model call: only
// the blocking jobs are returned so the model fixes those and keeps the rest.
export function describePlanProblems(problems = []) {
  const blocking = problems.filter(item => item.severity !== 'advisory');
  if (!blocking.length) return '';
  return ['计划有无法执行的分工，只修正下列任务：',
    ...blocking.map(item => `- ${item.taskId}（${item.code}）：${item.reason}`),
    '修正要求：每个任务写明可核对的产物路径或可观察的完成依据；不要把原目标原样当成一个分支。保留正确任务的编号与依赖。']
    .join('\n');
}

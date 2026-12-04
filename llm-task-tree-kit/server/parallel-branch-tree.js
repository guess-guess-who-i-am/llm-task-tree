import {contextStorageSnapshot,writeContextBlobs} from './shared-context-storage.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadTreeRegistry, findTree } from './tree-registry.js';
import {recordParallelSourceLocation} from './parallel-source-link.js';
import { patchNodeFields } from './tree-node-patch.js';
import {parseTreeNodeFields} from './tree-quality.js';
import {delegatedJob,deliveryCounts,presentedJobState} from './agent-outcomes.js';

const line = value => String(value || '').replace(/\r?\n/g, ' ').trim();
const section = (id, title, fields) => [
  `## ${id} - ${line(title)}`, '',
  ...Object.entries(fields).map(([key, value]) => `- ${key}: ${line(value)}`), ''
].join('\n');
const graph = id => `# GraphState\n\n- Current: ${id}\n- Next: ${id}\n- NextPlan:\n\n# Edges\n`;
const pendingRun=run=>!['accepted','failed','blocked','stopped'].includes(run.status);
function branchState(run,job) {
  if(delegatedJob(job)){
    const state=presentedJobState(job,run.jobs);
    return {Completion:state.deliveryStatus==='blocked'?'需重做':state.deliveryStatus==='delivered'&&run.status==='accepted'?'已完成':'进行中',
      CurrentResult:state.deliveryStatus==='blocked'?'本支已交棒，后代有未解决问题；已有成果保留。':state.deliveryStatus==='delivered'?'本支已交棒，后代成果已交付；整体结论以最终验收为准。':'本支仅完成交棒，仍在等待后代交付，不能作为业务完成。'};
  }
  if(job.status==='completed'&&!pendingRun(run)&&run.status!=='accepted')
    return {Completion:'进行中',CurrentResult:'本分支已实施并整合，成果已保留；整体尚未通过验收。'};
  if(['failed','blocked','stopped'].includes(job.status)||(!pendingRun(run)&&run.status!=='accepted'))
    return {Completion:'需重做',CurrentResult:'本轮未获验收，失败原因与保留成果见并行运行窗口。'};
  if(job.status==='completed')return run.finalReviewOnly&&run.status!=='accepted'&&run.review?.verdict!=='pass'
    ?{Completion:'进行中',CurrentResult:'本分支已实施并整合，待整体最终验收。'}
    :{Completion:'已完成',CurrentResult:'本分支已实施并通过适用验收。'};
  return {Completion:['queued','planned',undefined].includes(job.status)?'未开始':'进行中',CurrentResult:'宿主正在推进本分支，尚未交付。'};
}

export async function readParallelSource(projectRoot, { treeId, subtree, nodeId } = {}) {
  const registry = await loadTreeRegistry({ projectRoot, registryFile: path.join(projectRoot, 'task-trees.json'), create: false });
  const entry = findTree(registry, treeId);
  if (!entry) throw new Error(`找不到选中的树：${treeId}`);
  const relative = subtree || entry.path;
  const resolved = path.resolve(projectRoot, relative);
  if (!resolved.startsWith(path.resolve(projectRoot) + path.sep) || !relative.endsWith('.md')) throw new Error('任务树路径必须属于当前工程');
  return { tree: { id: entry.id, title: entry.title, path: path.relative(projectRoot, resolved).replace(/\\/g, '/') },
    markdown: await readFile(resolved, 'utf8'), nodeId: nodeId || '' };
}

// Materialize a run-only execution view. Business topics stay in their source
// tree; the execution window opens this history without adding content nodes.
export async function materializeParallelBranches(projectRoot, run, jobs = run.jobs) {
  const prefix = `P_${run.id.replace(/-/g, '')}`;
  run.branchTree = {...run.branchTree, id: `parallel-${run.id}`, path: `subtrees/parallel-${run.id}.md`,
    planPath: `subtrees/parallel-${run.id}.plan.json`, title: `并行：${run.goal?.immediate || run.objective}` };
  await mkdir(path.join(projectRoot, 'subtrees'), { recursive: true });
  for (const job of jobs) {
    job.executionNodeId ||= `${prefix}_${job.taskId.replace(/\./g, '_')}_${createHash('sha256').update(job.taskId).digest('hex').slice(0, 8)}`;
    job.subtreeFile ||= `subtrees/${job.executionNodeId}.md`;
    job.taskFile ||= `subtrees/${job.executionNodeId}.task.json`;
    const context=contextStorageSnapshot({branchContext:job.branchContext});
    await writeContextBlobs(projectRoot,context.blobs);
    await writeFile(path.join(projectRoot, job.taskFile), JSON.stringify({
      sourceTree: run.sourceTree, taskId: job.taskId, sourceNodeId: job.nodeId, title: job.title,
      instruction: job.instruction, workEstimate:job.workEstimate||'', ...context.value, dependsOn: job.dependsOn,
      inputPaths:job.inputPaths||[],
      deliverables:job.deliverables||[],acceptanceCriteria:job.acceptanceCriteria||[],
      ...(job.parentTaskId ? {parentTaskId:job.parentTaskId} : {}),
      ...((job.sharedContract||run.sharedContract) ? {sharedContract:job.sharedContract||run.sharedContract} : {})
    }, null, 2) + '\n', 'utf8');
    const file = path.join(projectRoot, job.subtreeFile);
    try { await readFile(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await writeFile(file, '# LLM Task Graph\n\n' + section(job.executionNodeId, job.title, {
        Completion: '未开始', Problem: `如何完成“${job.title}”？`,
        Approach: '按分配任务更新实际业务主题；本节点仅记录运行状态，执行细节留在运行记录。',
        Input: `来源节点 ${job.nodeId}；${run.sourceTree?.path || 'task-tree.md'}`,
        Output: '本分支实际交付物与结果证据。', Metrics: '完成指定交付物并说明仍未解决的问题。',
        Notes: `完整任务说明见 ${job.taskFile}。`,
        CurrentResult: '尚未执行，结果待工作分支完成后合入。', NextIdea: `执行 ${job.taskFile} 的完整任务，并保存结果。`, SelectedSkills: ''
      }) + graph(job.executionNodeId), 'utf8');
    }
  }
  let markdown = `# LLM Task Graph Subtree\n> Fold root: ${prefix}\n\n` + section(prefix, '本轮并行任务', {
    Completion: '进行中', Problem: `如何完成本轮目标？`,
    Input: `来源：${run.sourceTree?.path || 'task-tree.md'}；目标全文见 ${run.branchTree.planPath}。`,
    CurrentResult: `本轮 ${run.jobs.length} 个分支；完整进度见并行运行窗口。`,
    NextIdea: '进入各分支子树查看当前任务与结果。'
  });
  for (const job of run.jobs) markdown += section(job.executionNodeId, job.title, {
    ...branchState(run,job),
    Problem: `如何完成“${job.title}”？`, Folded: 'true', SubtreeFile: job.subtreeFile, SubtreeCount: '1'
  });
  markdown += graph(prefix);
  const byId = new Map(run.jobs.map(j => [j.taskId, j]));
  for (const [i, job] of run.jobs.entries()) markdown += `\n## EP${i} - 分支\n- Endpoints: ${byId.get(job.parentTaskId)?.executionNodeId || prefix}, ${job.executionNodeId}\n- Label: 分支\n`;
  let edge = 0;
  for (const job of run.jobs) for (const dep of job.dependsOn) markdown += `\n## ED${edge++} - 前置结果\n- Endpoints: ${byId.get(dep).executionNodeId}, ${job.executionNodeId}\n- Label: 前置结果\n`;
  await writeFile(path.join(projectRoot, run.branchTree.path), markdown, 'utf8');
  await writeFile(path.join(projectRoot, run.branchTree.planPath), JSON.stringify({
    schema: 'parallel-branch-plan/v1', runId: run.id, sourceTree: run.sourceTree,
    goal: run.goal, coverage: run.coverage,
    jobs: run.jobs.map(({ taskId, parentTaskId, sharedContract, branchContext, nodeId, executionNodeId, title, workEstimate, inputPaths, writeSet, dependsOn, subtreeFile, taskFile, deliverables, acceptanceCriteria }) =>
      ({ taskId, nodeId, executionNodeId, title, workEstimate:workEstimate||'', inputPaths:inputPaths||[], writeSet, dependsOn, subtreeFile, taskFile, deliverables, acceptanceCriteria,
        ...(parentTaskId?{parentTaskId}:{}),
        ...((sharedContract||run.sharedContract)?{sharedContract:sharedContract||run.sharedContract}:{}),
        ...contextStorageSnapshot({branchContext}).value }))
  }, null, 2) + '\n', 'utf8');
  await recordParallelBranchResults(projectRoot,run);
  return run.branchTree;
}

export async function recordParallelBranchResults(projectRoot, run) {
  if (!run.branchTree) return;
  const file = path.join(projectRoot, run.branchTree.path);
  let markdown = await readFile(file, 'utf8');
  for (const job of run.jobs) {
    const state=branchState(run,job);
    markdown = patchNodeFields(markdown, job.executionNodeId, state).markdown;
    // A failed/stopped execution can still own unmerged edits in its retained
    // checkout. Status belongs in the index above; writing a failure sentence
    // into its semantic subtree creates a competing edit against that checkout.
    // Preserve successful siblings too when the overall run is interrupted.
    if(job.subtreeFile && job.status==='completed'
      && !['failed','blocked','stopped'].includes(run.status)){
      const subtreePath=path.join(projectRoot,job.subtreeFile);
      const original=await readFile(subtreePath,'utf8');
      // P_ nodes are host execution receipts; user/business tree fields are
      // outside this projection. Preserve agent-authored detail if present.
      const node=parseTreeNodeFields(original).find(node=>node.id===job.executionNodeId);
      const fields={Completion:state.Completion};
      if(!node?.fields.CurrentResult||/^(尚未执行，结果待|宿主正在推进本分支|本分支已实施|本支已交棒|本支仅完成交棒|本轮未获验收)/.test(node.fields.CurrentResult))
        fields.CurrentResult=state.CurrentResult;
      const updated=patchNodeFields(original,job.executionNodeId,fields).markdown;
      if(updated!==original)await writeFile(subtreePath,updated,'utf8');
    }
  }
  markdown = patchNodeFields(markdown, `P_${run.id.replace(/-/g, '')}`, {
    Completion: run.status === 'accepted' ? '已完成' : pendingRun(run)?'进行中':'需重做',
    CurrentResult: `本轮已交付 ${deliveryCounts(run.jobs).completed}/${deliveryCounts(run.jobs).total} 个执行分支；另有 ${deliveryCounts(run.jobs).delegated} 个分支已交棒。${run.status === 'accepted' ? '结果已整合并通过最终验收。' : pendingRun(run)?'结果待整体最终验收，宿主运行尚未结束。':'整体任务未获验收，失败原因与保留成果见并行运行窗口。'}`
  }).markdown;
  await writeFile(file, markdown, 'utf8');
  await recordParallelSourceLocation(projectRoot,run);
}

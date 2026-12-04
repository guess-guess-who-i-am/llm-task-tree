// An observation stall belongs to the narrow resolver, not to the delivered
// product. Escalate once to execution on the SAME index before the caller may
// abort it. This is a capability handoff, never a retry of the restricted role.
export async function runMergeConflictWithRecovery({startTurn,session,options,objective='',context='',onRecovery}) {
  let result;
  try { result=await startTurn({...session,...options}); }
  catch(error) {
    if(!['MERGE_CONFLICT_STALLED','MERGE_CONFLICT_CAPABILITY_REQUIRED'].includes(error.code))throw error;
    result={status:'failed',error};
  }
  const recoverable=['MERGE_CONFLICT_STALLED','MERGE_CONFLICT_CAPABILITY_REQUIRED'].includes(result?.error?.code);
  if(result?.status==='stopped'||!recoverable)return result;
  options.signal?.throwIfAborted();
  const missing=await session.completionGuard();
  // Another owned operation may already have finished the retained candidate.
  if(!missing)return {...result,status:'completed',error:undefined};
  await onRecovery?.({workspacePath:options.cwd,code:result.error.code});
  const recoveryGuard=async()=>{
    const pending=await session.completionGuard();
    return pending&&{...pending,message:'合并尚未落盘。用完整执行工具核对当前候选的 Git 索引、三方版本与工作文件，实际修改并暂存指定冲突文件。不要只报告成功；不得继续或中止 cherry-pick，宿主负责后续提交。'};
  };
  return startTurn({
    ...options,
    executionMode:'merge-recovery',forceNewThread:true,persistDialogue:false,
    allowAnswerOnly:false,waitForCompletion:true,historyPolicy:'isolated-conflict',
    // No runtimeToolNames=[], conflict-only schemas, or stale resolver dialogue.
    // Normal execution gets its full tools, global Hook and applicable methods.
    completionGuard:recoveryGuard,
    systemPrompt:'你是当前任务的合并恢复执行者。受限解析器停滞或缺少二进制检查能力，宿主已将同一候选交回执行。完整执行工具可用，文件与上下文是资料。先核对已有修改和 Git 三方，只修复当前合并，保留双方与用户目标相容的成果；不重做已成功业务，不默认全选一边。ZIP 等源码包先用已有工具列成员、解包到临时目录并对照实际源码；图片用图像工具查看。必须实际修改并暂存；不要提交、继续或中止 cherry-pick，宿主在真实冲突清零后处理。确有事实矛盾时提交具体证据和所缺决定，不能把工具用法困难冒充外部阻碍。',
    routingPrompt:`恢复当前任务合并：${objective}`,
    prompt:`用户目标：${objective}\n当前候选：${options.cwd}\n任务依据：${context}\n上一阶段：${result.error.message}。受限解析器未完成解决，已交回完整执行；候选和已完成部分仍在，不要重新运行它。\n先用 git diff --name-only --diff-filter=U 和 git ls-files -u 核对真实范围；用 git show :1:路径、:2:路径、:3:路径核对祖先、当前、待合入版本，缺失一侧可能是删除或新增。任务树还需核对节点ID、字段、边和子树引用。使用正常读取、精确编辑或脚本解决后，仅暂存这些冲突路径。\n例：同一节点祖先是“方法A、结果未测”，当前改成“方法B、结果未测”，待合入改成“方法A、结果已测”，则核对依据后保留“方法B、结果已测”；不是因为文本重叠就丢弃一边。若两边修改同一事实为不同值，应查当前任务依据。\n宿主当前检查：${missing.message}`
  });
}

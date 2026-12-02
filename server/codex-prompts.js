/**
 * What the task graph's Codex button actually sends.
 *
 * The prompts are built from the live tree instead of being typed by the user, because the two
 * things that make a turn useful — which node is Next and what its NextIdea says — are exactly the
 * things that go stale in a hand-written prompt. Keeping them pure keeps them testable: the server
 * reads the tree, these functions decide the wording.
 */

// Shared by direct execution, planners and workers so content ownership does
// not change when the same task is delegated or edited again.
export const CONTENT_TREE_OWNERSHIP = '内容归属：树按用户目标和实质主题组织。同一主题更新原节点及其子树，保留原ID；更正与补充替换过时内容，不复制修改容器。一个节点含多个可分别说明的问题、成果或完成标准时，在其下建带具体题目的分枝，即使只由一个Agent执行；用 task_tree_subtree(action=write,foldRoot,path,children:[{id,title,fields}],reason) 一次写入，旧成果自动保留并连接；父节点留背景、核心问题、总思路及理由、评价标准和当前结论。标题写实际主题短语，不能仅叫子树、分支或节点编号，同级标题要体现实际差别；子问题只有一个时直接补在当前画布。相同主题复用已有节点，内容仍准确就不改树。';
// One shared writing contract; the executing runtime injects it once for every
// role. Presets also carry it when handed to an external Codex host.
export const CONTENT_TREE_WRITING_GUIDANCE = [
  '【任务树写作】树写问题与思路，不写执行日志；树按问题逻辑组织，不必与执行流程的块、顺序或状态一致，不要生成或补写步骤记录，不把这些当作完成条件。上层节点要能独立读懂：Problem 是问题，Approach 用大白话说做法及因果理由，Metrics 是怎样判断用户效果，CurrentResult 是当前结论、适用范围和真实缺口，Input/Output 写实际应用需要的信息和产生的效果；具体子问题的原理放在所属底层子树。',
  '重要背景、决定、理由和结论直接写在节点里，读懂节点不必打开外部文档；证据路径可选，只供查证。过程只在改变方法、约束或判断时提炼成结论，命令、读写顺序和测试流水留在会话与运行日志。只有问题理解、方案理由、用户效果、活动约束或结论变化时才更新；内容仍准确就不改树。',
  '解释和研究节点要写方法本身怎样工作，不能用研究过程代替方法本身：对象怎样变化、为什么有效、适用条件和反例是什么；“已阅读、已比较、已交付”只说明做过工作，不是答案。',
  '研究节点示例（只示范表达）：空泛写法是「读了综述、比较了标签、已交付」；有效写法是「人工逐步标注教模型判断局部对错，多次续跑的成功比例教它估计指定模型和预算下能否完成」，读者据此能解释方法怎么工作。',
  'Approach 必须能判真假：写清实际怎么做、依据的现状或证据、以及为什么这样能产生所述效果；不写“可以考虑/大概是这样”，没查清就写明缺哪条证据。',
  '写法示例（只示范表达，不是本项目事实）：问题：怎样避免两人约到同一时段？思路：因为可能同时提交，所以保存时原子占用时段，只有一人成功。结论：已能防重复预约；取消后能否重新预约尚待验证。'
].join('\n');

/** Asks the model for the widget and nothing else, so the turn stays as small as it can be. */
export const OPEN_GRAPH_PROMPT = "调用 task_tree_open 打开任务图。只做这一件事，不要解释，不要调用其它工具。";

export const PRESETS = ["open", "next", "chain"];

/**
 * One step on the Next node. Repeats the two rules that are easy to break from a fresh context:
 * NextPlan is the user's memo and must not be executed, and focus is the user's to move.
 */
export function buildNextStepPrompt({
  nodeId,
  title,
  nextIdea,
  rootPurpose,
  rootDirection,
  rootSuccess,
  nextProblem,
  stageSuccess
} = {}) {
  // An empty NextIdea is not a reason to refuse work: the node's own problem and
  // stage goal already say what is unresolved. Refusing here made the IDE button
  // dead until the user hand-wrote a field, which is the opposite of enabling.
  const idea = (nextIdea || "").trim()
    || (nextProblem ? `按本阶段目标推进并给出结论：${String(nextProblem).trim()}`
      : `按节点「${title || nodeId}」尚未解决的问题推进并给出结论`);
  if (!nodeId) return { prompt: "", blocked: "任务图里没有 Next 节点，先在界面上把 Next 指到一个节点。" };

  return {
    prompt: [
      "【任务图 · 执行下一步】",
      `Next: ${nodeId}${title ? ` - ${title}` : ""}`,
      `Root purpose: ${String(rootPurpose || "(not recorded)").trim()}`,
      `Project direction: ${String(rootDirection || "(not recorded)").trim()}`,
      `Success test: ${String(rootSuccess || "(not recorded)").trim()}`,
      nextProblem ? `Active stage goal: ${String(nextProblem).trim()}` : "",
      stageSuccess ? `Active stage success test: ${String(stageSuccess).trim()}` : "",
      `NextIdea: ${idea}`,
      "",
      "先核对这个 NextIdea 是否已被当前产物完成：已完成就继续下一个真实缺口，不必重做。",
      "本轮做完当前请求中所有属于该节点的可执行目标；NextIdea 是方向，不是单步上限。不读 GraphState.NextPlan（用户备忘，可能过期），也不改 Current / Next / NextPlan。",
      CONTENT_TREE_OWNERSHIP,
      CONTENT_TREE_WRITING_GUIDANCE,
      "只把已读取或已运行证据验证过的事实写成完成；计划、文件名、截图或预期设计都不能单独证明完成。",
      "节点语义字段只写简明中文结论；可保留 LLM、token、API、必要名称、ID 和路径。代码、JSON、命令、公式、原始数据、日志和复杂英文术语放进证据文件，不要写进节点。",
      "CurrentResult 必须直接回答用户的根本目标或当前阶段目标：保留用户目标原意，说明现已具备的能力或证据、仍缺的部分，以及因此现在能否宣称达到目标。数字可选；不能只写“已有方向性进展”等空泛判断，最多保留 3 个影响决策的事实；解决思路及理由留在Approach，原始实现证据按需查证。",
      "NextIdea 可以具体，但必须说明它服务的方向和完成判据；不要把具体执行动作当成项目方向。",
      `仅当问题理解、方案理由、用户效果、活动约束或结论改变时，用 task_tree_write 提炼到 ${nodeId}；内容仍准确就不改树。写树结果会返回 changes，按需转述，不凭记忆推断。`
    ].join("\n"),
    blocked: ""
  };
}

/**
 * One step of the chain loop. The server already computes the loop's own prompt and its stop
 * condition, so this only decides whether sending is honest: a chain that should stop gets the
 * reason handed back instead of a turn that would spin on nothing.
 */
export function buildChainPrompt({ agentPrompt, shouldStopLoop, stopReason } = {}) {
  if (shouldStopLoop) return { prompt: "", blocked: `链式循环现在该停：${stopReason || "未说明原因"}。` };
  const body = (agentPrompt || "").trim();
  if (!body) return { prompt: "", blocked: "拿不到链式单步的上下文。" };
  return { prompt: `【任务图 · 链式循环】\n${body}`, blocked: "" };
}

/**
 * @param {"open"|"next"|"chain"} preset
 * @param {{focus?: object, chain?: object}} live state read from the tree
 */
export function buildPresetPrompt(preset, { focus = {}, chain = {} } = {}) {
  if (preset === "next") {
    return buildNextStepPrompt({
      nodeId: focus.nodeId,
      title: focus.title,
      nextIdea: focus.nextIdea,
      rootPurpose: focus.rootPurpose,
      rootDirection: focus.rootDirection,
      rootSuccess: focus.rootSuccess,
      nextProblem: focus.nextProblem,
      stageSuccess: focus.stageSuccess
    });
  }
  if (preset === "chain") {
    return buildChainPrompt(chain);
  }
  return { prompt: OPEN_GRAPH_PROMPT, blocked: "" };
}

/** Menu entries, with the reason a disabled one is disabled, so the UI never guesses. */
export function describePresets({ focus = {}, chain = {} } = {}) {
  const next = buildNextStepPrompt({
    nodeId: focus.nodeId,
    title: focus.title,
    nextIdea: focus.nextIdea,
    rootPurpose: focus.rootPurpose,
    rootDirection: focus.rootDirection,
    rootSuccess: focus.rootSuccess,
    nextProblem: focus.nextProblem,
    stageSuccess: focus.stageSuccess
  });
  const loop = buildChainPrompt(chain);
  return [
    { id: "open", label: "打开任务图", hint: "只把可交互界面放进对话，不动树", blocked: "" },
    {
      id: "next",
      label: focus.nodeId ? `执行下一步：${focus.nodeId}` : "执行下一步",
      hint: focus.title || "",
      blocked: next.blocked
    },
    { id: "chain", label: "链式循环推进一步", hint: chain.position || "", blocked: loop.blocked }
  ];
}

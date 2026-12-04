// The user-visible failure is a run that keeps buying model rounds without
// changing anything. Counting tokens or rounds is not evidence of progress, and
// neither is a successful tool return: the research this follows (ProCredit's
// verification delta, process-benchmark labels) is explicit that a query can be
// zero-immediate-progress yet necessary. So this only escalates on one thing:
// a long stretch in which no artifact changed, no verification ran, and no tool
// returned new information. Advice is concrete and names what was observed; it
// never assigns a score and never claims the work was worthless.
export const PROGRESS_ROUNDS_BEFORE_ADVICE = 8;
export const PROGRESS_ROUNDS_BEFORE_STOP = 30;

// These are artifact-producing tools. A successful call is an observed change
// in the workspace, not proof that the user goal was reached.
export const ARTIFACT_TOOLS = new Set([
  'apply_patch', 'write_file', 'edit_file', 'task_tree_write', 'task_tree_subtree',
  'task_tree_session', 'task_tree_node_patch'
]);

// A passing run of an existing check is verification evidence. Exit status is
// the only thing read here; output text is never parsed for the word "success".
const TEST_COMMAND = /(?:\bnode\s+--test\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|\bpytest\b|\bpython(?:\d+(?:\.\d+)*)?\s+-m\s+unittest\b|\bcargo\s+test\b|\bgo\s+test\b)/;
// Command-shaped tools that can carry a verification run, including the batch form.
const COMMAND_TOOLS = new Set(['exec_command', 'exec_commands', 'parallel_commands']);

function commandOf(call) {
  let args = call?.function?.arguments;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return ''; } }
  // A batch tool carries a list; concatenate so the same recognition applies.
  const batch = args?.commands;
  if (Array.isArray(batch)) return batch.map(child => String(child?.command ?? '')).join('\n');
  return String(args?.command ?? args?.cmd ?? '');
}

function succeeded(result) {
  if (!result || result.ok === false) return false;
  if (result.error || result.isError || result.hookBlocked || result.timedOut) return false;
  if (result.running === true) return false;
  if (Number.isInteger(result.exitCode) && result.exitCode !== 0) return false;
  return true;
}

// One call's contribution to the three independent progress channels.
export function classifyCall(call, result, {observationRepeated = false} = {}) {
  const name = call?.function?.name || '';
  const passed = succeeded(result);
  const artifact = passed && ARTIFACT_TOOLS.has(name);
  const verification = passed && COMMAND_TOOLS.has(name) && TEST_COMMAND.test(commandOf(call));
  // A repeated read with identical content carried no new information; anything
  // else that succeeded and was not flagged as a repeat is treated as novel.
  const information = passed && !observationRepeated;
  return { artifact, verification, information };
}

export function createProgressWatchdog({
  advisoryAfter = PROGRESS_ROUNDS_BEFORE_ADVICE,
  stopAfter = PROGRESS_ROUNDS_BEFORE_STOP,
  // Repeating the same observation is the one signal that distinguishes
  // circling from investigating. Real traces show long stretches of legitimate
  // reading with fresh evidence every round; those must pass untouched.
  repeatsBeforeAdvice = 2,
  enabled = true
} = {}) {
  let rounds = 0;
  let quietRounds = 0;      // rounds since the last artifact/verification change
  let uninformativeRounds = 0; // rounds since any tool returned new information
  let repeatsInQuiet = 0;   // repeated observations inside the current quiet stretch
  let advised = false;       // one advice per stall episode, cleared by real change
  let observed = { artifactRounds: 0, verificationRounds: 0, informationRounds: 0, repeatedReads: 0 };

  return {
    // A round is one completed model response that executed at least one tool.
    // Rounds with no tool calls end the turn and are not progress questions.
    noteRound(entries = []) {
      if (!enabled || !entries.length) return;
      rounds += 1;
      let artifact = false, verification = false, information = false, repeats = 0;
      for (const entry of entries) {
        const verdict = entry?.verdict || classifyCall(entry?.call, entry?.result, { observationRepeated: entry?.observationRepeated });
        artifact ||= verdict.artifact;
        verification ||= verdict.verification;
        information ||= verdict.information;
        if (entry?.observationRepeated) { repeats += 1; observed.repeatedReads += 1; }
      }
      if (artifact || verification) {
        observed.artifactRounds += artifact ? 1 : 0;
        observed.verificationRounds += verification ? 1 : 0;
        quietRounds = 0; repeatsInQuiet = 0; advised = false;
      } else {
        quietRounds += 1;
        repeatsInQuiet += repeats;
      }
      if (information) { observed.informationRounds += 1; uninformativeRounds = 0; }
      else uninformativeRounds += 1;
    },
    // Advice once per stall episode: repeating it every round would add context
    // without adding information, which is the behaviour this aims to stop.
    // It fires only when the stretch is long AND shows actual circling, so a
    // branch doing real investigation is never nudged.
    advice() {
      if (!enabled || advised) return null;
      if (quietRounds < advisoryAfter || repeatsInQuiet < repeatsBeforeAdvice) return null;
      advised = true
      return {
        role: 'system',
        content: `【过程证据：连续 ${quietRounds} 轮没有产生推进】宿主观察到：最近 ${quietRounds} 轮没有成功写入文件或任务树，也没有跑通一项已有检查；其中最近 ${uninformativeRounds} 轮连新信息也没有取得。这不是对调查价值的判定，调查本身可以没有即时推进。\n请在当前回复里做其中一件：\n1) 直接产出本 Task 要求的实际成果（写文件、改树、实现功能），不要再用旁白描述将要做什么；\n2) 跑一项已存在的检查命令，用真实回执说明当前状态；\n3) 如果确实被外部条件卡住，用 task_tree_delivery_blocked 提交具体阻碍、已尝试的办法和恢复条件。\n不要重复已经取得过的读取，不要为凑步骤调用工具。`
      };
    },
    // A silent branch that also stopped learning is not going to converge by
    // buying more rounds. Stop it with a diagnosable state instead of letting
    // it run until the user notices.
    verdict() {
      // Stopping needs all three: a long dry stretch, no new information, and
      // actual repetition. Investigating with fresh evidence never qualifies.
      const stalled = enabled && quietRounds >= stopAfter
        && uninformativeRounds >= stopAfter && repeatsInQuiet >= repeatsBeforeAdvice;
      return {
        stalled,
        rounds,
        quietRounds,
        uninformativeRounds,
        repeatsInQuiet,
        ...observed,
        ...(stalled ? {
          code: 'WORKER_NO_PROGRESS',
          message: `分支连续 ${quietRounds} 轮既没有落盘改动、没有通过任何检查，也没有取得新信息；已停止继续购买模型轮次。工作区与会话保留，可从该分支恢复。`
        } : {})
      };
    },
    snapshot() { return { rounds, quietRounds, uninformativeRounds, repeatsInQuiet, enabled, ...observed }; }
  };
}

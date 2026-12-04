// Guidance uses the existing native capabilities; it adds no planning request,
// hidden execution, read cache, or completion shortcut.
export function readyWorkGuidance(toolNames,{completionReview=false}={}) {
  const names=new Set(toolNames);
  return [
    '【本轮就绪工作】每次发工具前，直接把输入已知、互不依赖的必要工作放在同轮多个 tool_calls；只有后一项的路径、参数或行动确实取决于前项结果时才返回模型再决定。已确认用途、输入和副作用的现有检查可直接成批运行，无需例行先列目录或逐份读脚本；需判断内容或安全性、遵守前置协议时仍先读。无需另写计划或启动规划模型。不要为了填满并发而增加调查。',
    '树上下文或宿主回执已提供的字段直接复用；缺哪些字段才定向读取哪些节点。不要例行依次读取焦点、同一节点、摘要、整树。并发修改、回执失败、窗口不完整或确需核对最新状态时，仍应重新读取；不能用旧状态代替验证。',
    ...(names.has('read_files')?['已知文件一次 read_files；协议指定的文件顺序用 mode="ordered" 交给宿主执行，不在每份之间再请求模型。']:[]),
    ...(names.has('exec_commands')?['例：已知要核对报告来源并复算两份独立实验时，同轮调用 read_files 读取已知报告（若可用），并调用 exec_commands({"commands":[{"id":"experiment-a","command":"node verify-a.mjs"},{"id":"experiment-b","command":"node verify-b.mjs"}]}). 示例路径只是说明，实际只用已确认的路径；有共享写入或结果依赖时按序执行。']:[]),
    ...(completionReview&&names.has('completion_review_verify_batch')?['验收例：来源路径和验证脚本已知时，报告/节点读取与必要核查在同轮提出，两份独立复算用 completion_review_verify_batch 一次提交；写缓存的测试项设置 testWorkspace=true。不要先查一类、等模型、再查另一类。']:[]),
    ...(names.has('command_session')||names.has('completion_review_session')||names.has('inspect_command_session')||names.has('task_tree_session')?['不同会话的结果消费在同轮提出；长命令用 command_session/completion_review_session/inspect_command_session 的 wait 等新输出或退出，需定时诊断才用 poll；task_tree_session 仍用 poll。同一会话的消费/停止有先后关系。running 不是成功，需取得最终回执。']:[]),
    completionReview?'全部核心要求已有有效证据、命令均已结束且无未解决阻断时，直接单独提交 completion_review_submit；不要只为重复确认结论、改措辞或补非必要旁证再开一轮。失败或缺证时继续定向核查，绝不提前通过。':'按交付缺口推进；新增调查应回答一个会改变实现、准入或验收决定的具体未知，不因检索到更多材料就扩大范围。有效写入与验证直接复用，只修缺失或错误；相关输入、实现或验收条件变化才重验，不为润色反复重写。'
  ].join('\n');
}

export function sessionPollKey(call) {
  if(!['command_session','completion_review_session','inspect_command_session','task_tree_session'].includes(call.function.name))return null;
  try {
    const args=JSON.parse(call.function.arguments||'{}');
    return (args.action==='poll'||(args.action==='wait'&&call.function.name!=='task_tree_session'))
      &&typeof args.sessionId==='string'&&args.sessionId.trim()?JSON.stringify([call.function.name,args.sessionId]):null;
  }catch{return null;}
}

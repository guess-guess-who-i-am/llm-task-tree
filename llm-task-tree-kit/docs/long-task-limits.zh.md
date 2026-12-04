# 长任务限制审计与修复

## 1. 用户目标与根因

长任务可以运行很久、调用任意多轮工具。只有模型API无响应/响应停滞才触发超时；不是给总任务换一个更大的数字。原ROOT失败见 turn-timeout-resume.zh.md：累计600秒计时器在工具进行中取消父任务和并行分支，前三轮HTTP200并不代表API超时。

此次找到的执行链限制：startDeepSeekTurn累计10分钟；Planner、合并协调与同伴续接90秒；共享Worker RPC10分钟；任务树MCP请求90秒；MCP到本地服务HTTP5分钟；exec_command默认60秒；Hook配置默认60秒；普通Stop修复最多两次；节点“模型一起想”检索最多四次；协调器drain最多20次等待。全部从任务执行路径移除。旧completionTimeoutMs/totalTimeoutMs参数不再控制执行，旧exec_command.timeoutMs仅保留兼容旧工具历史并忽略。

共享Worker及任务树自动启动也不再用总启动截止；真正子进程退出/启动错误仍上报。启动锁60秒的陈旧锁清理只用于恢复启动互斥，不杀任务。分发升级采用long-task-v2 socket命名，避免新IDE连上还持有旧命令超时的常驻Worker；旧Worker不强杀，已有工作不受影响，新版本项目仍共用一个Worker。

附件OCR、解析子进程与任务图截图的执行时间上限也移除；文件类型、大小和解析内存规则保留，它们是输入/资源约束，不是执行轮数或总时限。项目选择的服务探活、模型列表请求、配置锁、模型网关重试及进程退出清理保留各自用途，不能拿它们计量正常任务的年龄。

## 2. 现在的API超时定义

MODEL_AGENT_MAIN_HEADERS_TIMEOUT_MS默认60000：每一次网关请求单独等待响应头，超时后沿已有网关/模型恢复策略处理。

MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS默认120000：响应头到达后，响应体连续没有任何字节才超时。正文、思考、工具调用参数或SSE心跳字节都重置计时。一个持续输出15分钟的请求不会因累计时长失败。非流式摘要和错误响应体也走此监测。Planner可分别配置TASK_TREE_PLANNER_HEADERS_TIMEOUT_MS和TASK_TREE_PLANNER_STREAM_IDLE_TIMEOUT_MS；普通配置继承主模型。

这不是承诺推理快于60/120秒。有些网关先发头而后缓存全部输出，会被归类为停滞；可调整请求等待配置，不需要调整总任务时限。设0会禁用对应IDE监测，但底层网络仍可能返回错误。供应商自身推理/连接上限不由本IDE控制。

API响应头失败可自动换网关并重试，每次请求最多三次，不是工具调用或工作轮数限制。非超时暂时错误耗尽尝试后，任务保留并退避续跑；接收部分流后保留文字自动续写，不重跑已完成工具。响应头/流停滞的API超时仍能结束，原发送按钮空输入可继续。详见 execution-recovery-policy.zh.md。

## 3. 仍然可能失败的真正原因

手动停止是stopped，不是failed。连接断开、鉴权错误、模型输出截断、无效响应、磁盘/子进程错误，以及最后检查确实不能完成，仍须如实报告；不能把错误当成功。普通Stop Hook可不限次继续修复，但检查Agent保留用户此前要求的最终修复失败就停止，不再进入无限修复循环。工具错误仍作为结构化结果交回模型供纠正，不因工具数量多而终止。

无总时限意味着真的卡死的本地工具不会自动被杀；用户可手动停止。全局Hook/MCP之外的第三方脚本如果自行设置超时、远端SSH断线、关机或上游API断开仍可能中断，不能声称这些全部消失。

## 4. 证据与复测入口

先增加两个窄回归，原代码失败：模拟工具耗时1小时触发累计截止；实际Hook超过配置1秒被杀。修复后通过，并新增持续流15分钟、API停滞保留部分输出、手动停止无响应体、共享RPC1小时以及MCP写操作超旧时限且连接可复用。已有55轮工具不重复写、长上下文摘要、八调用方隔离、真实Git合并和检查失败不重做测试保持通过。

运行安装版Node的 --test，对应 server/deepseek-run.test.js、agent-runtime.test.js、shared-agent-worker.test.js、task-tree-agent-tools.test.js、codex-coordinator.test.js、codex-run.test.js、execution-progress.test.js、dialogue-state.test.js。模拟小时级时钟用于验证截止规则，不宣称真实模型已执行一小时。浏览器流程另用 subtree-workspace-ui.test.js 与 scripts/test-timeout-resume-live-ui.mjs 验证停止、续接、编辑和附件，真实上游速度不在本次通过标准内。

实现参考：Node Web Streams reader.read/cancel与AbortSignal，https://nodejs.org/api/webstreams.html ；Fetch超时讨论 https://stackoverflow.com/questions/71511467/fetch-api-increase-timeout 。本地MCP HTTP使用Node HTTP client替代自带隐式响应超时的fetch，避免外层再次截断长工具；无新依赖。

最终结果：运行时/持久化/附件126项全部通过；并行流水线、API路由、摘要、对话与MCP相邻集成31项通过；停止/编辑/导出、空发送续接、附件发送三项Chromium场景通过。MCP总脚本全部用例通过；安装版核心69项通过（与上述测试重叠，不累加）。

5518与5505在确认没有活跃节点及运行记录后定向重载，均换为新进程；主树、子树、对话和运行记录共28文件哈希无变化。两项目实际连接相同新版共享Worker，工具描述明确无执行时限。真实页面空发送续接仍指向原树/节点，拦截发送避免调用模型，原记录无变化。源码/安装版/插件19个本次分发文件逐字节一致；工程树精炼及执行流程漂移检查通过。

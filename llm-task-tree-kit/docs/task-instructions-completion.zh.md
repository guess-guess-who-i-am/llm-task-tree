# 完整任务说明与完成状态

## 现象和首次偏离

并行分工的 instruction、branchContext 原文已保存在分支 `.task.json`，但 UI 只显示 Notes 文件路径。完整任务没有丢失，缺少实际展示入口。

执行者输出完成报告之后，仍可能运行 Stop Hook、保存对话、整合 Git 和唯一一次最终验收。旧提示词要求执行者声明“本轮已完成”，而最终检查工具事件未传给对话框，造成报告和宿主状态矛盾。

5505 在本次调查中运行的 eeac492b-8dcd-46b2-85de-0f6344fce3bc 最终失败：最后检查的 Stop Hook 报 STEP_EVIDENCE_MISSING。报告不能证明交付已被宿主接受；失败候选保留，没有自动重跑用户业务任务。此前用户举例的 ab275604-823c-453c-a892-cf258f7015f9 是旧运行，不是这个当前实例。

## 改动

节点详情和鱼眼提供“完整任务说明”，按需通过现有 `/api/file` 全文接口读取任务说明、分支上下文、共享约定和前置任务；没有 preview/maxChars 截断。相同请求去重，失败明确提示且可重试，旧文件无需重新规划。

执行者不再宣称宿主已完成，报告改为结果待整合验收。Stop Hook 收尾、继续修复、保存和最终验收有明确阶段；直接执行和并行最后检查都传递验收工具活动。验收活动与执行者输出隔离，不把检查文本或结构化判定混入执行者答复。分支“完成”表示已整合待验收，最终通过之后才标验收通过。

公开运行回执增加 workerCompleted、reviewActivity、continuationMessage 和 persistenceWarning，不改变已有 status 的语义。状态持久化故障会显示警告并释放运行控制器，不因完成回调保存失败而永久等待；这不代表保存故障已经恢复，关闭服务前仍需处理警告。

没有增加模型调用、分支检查 Agent、任务时限或工具次数限制。最终验收只有原有一位检查者；不从“完成”字样推断成功。

## 证据

先复现四项失败：缺少完整任务入口、读取错误无显示、Hook 续修无通知、检查进度未转发。修复后回归覆盖超过两万字说明尾部、HTML 文本转义、并发读取去重、旧文件、读取失败重试、Hook 续修、检查期间仍 running、最终失败和成果保留、唯一一次验收。真实 Git 流水线在 Worker 已完成而检查未结束时保持 checking，检查失败后终止且保存已经整合的文件。

真实浏览器在隔离测试工程的鱼眼中打开全文，尾部标记、分支上下文与前置任务均在 DOM 和可滚动面板中存在。没有执行或修改用户的人物建模任务。

参考：MDN details/toggle 文档 https://developer.mozilla.org/en-US/docs/Web/HTML/Element/details；StackOverflow 动态事件绑定讨论 https://stackoverflow.com/questions/73869854/eventlistener-not-always-being-loaded 。面板使用文档支持的 toggle 事件和捕获监听处理动态节点。


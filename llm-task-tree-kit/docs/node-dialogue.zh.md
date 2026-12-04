# 一个节点，一个持续对话

## 使用方式

同一棵树内，每个节点只保留一个对话入口，名称是“节点标题（节点 ID）”。再次点节点右上角的直接执行，或在聊天框发送消息，都会继续这个节点的完整历史，不增加同名会话。

左、右按钮切换不同节点的对话。独立话题请新建节点、子节点或树，不在同一节点内开多条聊天。

聊天框顶部的“删除”只删除对话，不删除节点、不改变任务树。执行中不能删除；执行结束后可删除，下次执行重新开始。

## 实现与契约

`server/dialogue-state.js` 用树 ID 和节点 ID 的二元组作为唯一会话索引；每个节点只保留最新执行记录，完整多轮文字仍保存在持续对话中。不按文字内容全局去重，也不截断历史。

`POST /api/codex/run` 的节点执行使用 `treeId`、`nodeId` 定位会话，忽略旧的自定义 conversationId。不同树即使都有 ROOT，也不会共用上下文。同一节点正在执行时再次启动返回 409；不同节点仍可并行。

`GET /api/codex/runs` 返回每个树节点的最新记录。

`DELETE /api/codex/conversation?treeId=…&nodeId=…` 删除该节点的持久化会话和执行索引；成功返回 `ok` 和 `deletedRunIds`，缺少参数返回 400，不存在返回 404，执行中返回 409。全局文字文件移入私有归档。完成状态在最后一次文字保存、运行时关闭之后才发布，防止删除后被晚到保存重新生成。

旧的重复执行记录先保存到项目 `.task-tree-dialogue-backups/`，再以最新对话替换索引；不同独立线程不胡乱拼接。早期单树记录未存 treeId 时归属该项目的方法树。删除前也会保存文字备份，全局文字归档在 `~/.codex/task-tree-dialogues/deleted/`。这些备份不自动进入模型上下文。项目备份目录已加入忽略规则，不应提交到 Git。

## 验证证据

Node：`macos/IDE/runtime/current/bin/node`。

- `--test server/node-dialogue.test.js server/dialogue-state.test.js server/thread-dialogue-store.test.js`：17 项通过，覆盖唯一节点索引、跨树隔离、全文/重复合法轮次、旧记录恢复、中断恢复和删除归档。
- `--test server/deepseek-run.test.js server/deepseek-dialogue.test.js`：16 项通过，覆盖原执行逻辑和保存完成后才解锁对话。
- `scripts/test-dialogue-history-ui.mjs`：界面存储及节点对话回归通过，含删除失败保留记录、空态、节点改名、跨树切换、发送失败保留输入。
- `scripts/test-node-dialogue-ui.mjs`：真实 Chromium、真实 IDE、共享 Worker 和本地 SSE 模型端到端通过；验证多轮复用线程、完整历史到达模型、两个节点只显示两项、删除不改树、刷新及服务重启不复活、400/404/409、可恢复备份。
- `scripts/audit-deployment-sync.mjs --json`：7 项分发一致性检查通过。
- 本机 5491、5866 两个 IDE 已更新重启，各保留两个节点会话、无重复；重启前后任务树文件哈希一致。

本地 SSE 模型用于检验会话契约，不代表真实 DeepSeek 的质量或速度测试。本轮没有新增真实 API 性能结论，也未修改用户业务树。

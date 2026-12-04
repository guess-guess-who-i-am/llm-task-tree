# DeepSeek 共用本机 Codex 配置

当前 IDE 的 Planner、直接执行、并行 Worker、节点模型问答和知识库问答读取同一套全局用户规则。共享来源是当前用户的 `CODEX_HOME`（默认 `~/.codex`），新工作目录无需复制全局配置。

## 实际来源与执行

- 全局 `AGENTS.override.md` 或 `AGENTS.md`，以及工作目录祖先的项目规则，完整载入。
- `~/.codex/hooks.json` 和项目 `.codex/hooks.json` 里的 command Hook 真正启动执行；返回的上下文进入模型请求。SessionStart 在新会话触发，UserPromptSubmit 每轮触发，工具调用触发 PreToolUse/PostToolUse，结束触发 Stop。模型续聊保留同一会话的文字；工具消息只在当前轮工具循环中保留，不作为长期历史。
- 直接使用 `~/.codex/skill-registry/skills-index.json`；复用全局 skill-router 的候选。`skills_list` 检索，`skills_read` 按确切 ID 或路径完整读取。重名返回候选，不悄悄选错。正文、命令输出与直接执行会话不裁切。
- 本机核验索引 16,432 条记录，全部路径存在；实际运行加上项目/kit 技能为 16,435 条。数字会随全局索引刷新变化，按路径计数而非按名称合并。
- 全部 18 个现有任务树 MCP 工具通过同一个 `scripts/mcp-server.mjs` 执行；直接执行额外绑定当前选中的树。树写入仍由服务端负责备份、保护 GraphState、同步状态和返回实际 changes。
- Mac 启动器读取系统代理并启用 Node 的环境代理，环回任务树请求排除代理。当前系统代理关闭时直接连接；已有环境代理优先。

Planner 只开放读取技能和上下文的工具，最终返回计划 JSON。问答/检索处理遵守只读范围。用户授权的执行通道才开放修改工具。这些范围来自具体任务，并不替代全局方法论。

## 已执行的证据

31 项集中自动化检查通过：完整正文、16,000 技能索引、刷新/重名、Hook 生命周期、生产 Planner 全局上下文、代理启动、中文 SSE 碎片、工具参数碎片、失败回传、Stop 修复、流中断和并发旧行为。

隔离端到端使用真实服务、真实任务树工具和项目 Hook，核验新增节点/边、字段更新、实际 changes、GraphState 保留、续聊工具历史、重启后两轮会话恢复；模拟模型的这个测试不代替真实网关测试。

真实 DeepSeek 网关测试在临时项目中读取全局 `method-task-tree` 正文及三份协议，用 `task_tree_write` 新增 N1 和 ROOT→N1 的 E1，第二轮复用同一会话修改 N1；宿主直接读取磁盘核验两次。首轮 63.266 秒、续聊 15.118 秒，总计 78.384 秒。其中首轮全局技能路由 46.343 秒、会话启动 Hook 117 毫秒、项目启动 Hook 62 毫秒、Stop 82 毫秒；续聊全局 Hook 2.250 秒。路由冷启动是首轮主要耗时，不能归为模型 token 生成耗时。

真实测试记录保存在本机临时目录 `/var/folders/q1/fjylgh7x6cx04ljtdp550ls40000gn/T/deepseek-global-e2e-Flz7Ig/`，其中 `result.json` 和 `run-*.json` 保存运行及 Hook 时间；目录为测试树，不是用户业务树。可复测 `scripts/test-deepseek-global-context.mjs`；带 `--mock` 运行无需真实网关的集成与恢复测试。

部署后两处服务 `http://127.0.0.1:5491`（IDE workspace）和 `http://127.0.0.1:5866`（建模世界）均恢复。workspace 原有 3 条已完成会话完整导出并恢复，建模世界旧服务没有直接执行会话。workspace 再次通过真实 DeepSeek 读取全局 Skill 并调用树工具，17.130 秒完成，核验任务树未修改。独立全局 Hook 核对确认全局提醒和方法论全文与源文件相同，路由候选存在，耗时 1.043 秒。源码、共享 kit、两个插件分发运行时一致性审计 7/7 通过。

## 能力边界

本次共用的是用户可配置的规则、方法论、技能正文、Hook 及任务树工具。Codex 宿主内部系统提示、Codex 桌面独有聊天管理和电脑控制接口没有可复制的实现，因此不能称两者全部请求内容字节相同，也不能声称所有技能依赖的桌面能力都可调用。技能若要求其他专属工具，需要相应工具宿主；读取到全文不等于拥有它依赖的工具。

全局 Hook 内部曾出现全库刷新 65 秒超时和检索 worker 冷启动失败；本次保持共用配置，展示 Hook 警告而不改写全局规则。真实成功测试的路由 Hook 无错误，日志中的警告是当前 Node 环境代理实现的实验性提示。

## 全局常驻 Worker 与关机恢复

此前技能检索使用常驻 GraphToolCall，但 IDE 每一轮仍启动并结束 MCP 子进程。现在所有生产模型入口都通过 `server/shared-agent-worker.js` 的同一私有 IPC 服务；全局 Skill 索引缓存也归该服务所有。每个项目复用一个 MCP 连接，不按 Worker 数量或执行范围重复启动；执行范围以请求参数传入，项目 cwd 和环境按连接隔离。多个模型请求并发执行，共享服务不是一个串行模型队列。任一连接取消不会终止其他任务的工具服务。

原有 GraphToolCall 检索服务直接复用，没有另建检索模型。macOS 登录预热由 `~/Library/LaunchAgents/local.task-tree.shared-agent.plist` 启动；预热进程每分钟检查存活，新进程才进行检索预热。已有进程不会重复启动。独立命令 `node scripts/prewarm-agent-worker.mjs` 可立即预热；在其他 Mac 上用 `node scripts/install-shared-worker-macos.mjs` 注册当前安装路径。

所有 DeepSeek 通道的文字上下文写入 `~/.codex/task-tree-dialogues/deepseek-UUID.json`（自定义 CODEX_HOME 则跟随该目录）；直接执行的界面索引在项目 `.task-tree-direct-state.json`。存储仅包含 user/assistant 文字和最少标识，不含 tool_calls、工具结果、推理过程、Hook 报告或输出事件。文本不裁切，文件私有权限，原子替换，并按会话串行写入。流式回答每 500 毫秒保存变化；正常停止服务前还会写盘。突然断电可能丢失最后未写入的至多一个保存周期，正在执行的命令不能靠保存文字恢复为继续运行。

直接执行、并行 Worker 续聊和分叉从磁盘取历史；模型继续调用工具时重新查询当前文件，避免把旧工具结果当成现状。重启时将未结束的直接执行标记为中断，保留已经产生的文字，用户可在原会话继续；不自动重放可能已经产生副作用的操作。

自动化验证包含两项目八请求同 PID、项目读取隔离、单连接取消、工具 Worker 重启、磁盘恢复、完整长文本、八会话并发、同文件二十次写入顺序，以及 DeepSeek 原生续聊/分叉。工具环境复用初始化在测试夹具中约 2.5–2.9 毫秒；该数值不包含全局检索、Hook、网关、模型推理和生成时间，不能宣称整轮回答只有几毫秒。关机之后内存必须重建，登录预热只能把这部分成本前移，不能消除模型/索引变更或首次开机的加载成本。

部署后的真实只读测试：两项目同时通过 DeepSeek 调用真实 task_tree_focus，共用 PID 31025，分别 8.475 秒和 9.226 秒；原会话文字续聊 4.872 秒。真实环境的运行时初始化为新项目 196 毫秒、续聊 102 毫秒（含全局规则/本地技能读取和 IPC），比夹具更有代表性。首轮全局路由分别 1.904 秒、3.053 秒，续聊路由 1.153 秒；检索共享串行锁会让同时路由有短队列，模型/API 请求本身仍并发。测试核验两棵树均未修改、磁盘无工具结果；测试会话在 IDE 中可回看。

节点多模型和知识库旧存储的 12/24 轮、4,000/8,000/12,000 字符限制已移除；测试保存并读回 30 轮、12,000 字问题和 20,000 字回答，前端测试 40 轮/80 条 API 消息，缓存配额失败不会裁减内存历史。检索结果/工具事件仍在当前界面显示但不落长期对话。模型请求里的检索上下文与真实对话用独立参数分开，避免旧式 TOOL_RESULT 伪用户消息被存成用户对话。API 自身的上下文窗口与生成上限仍客观存在，完整历史过大时会报模型限制，不悄悄截断。

复测入口：`node --test server/*dialogue*.test.js server/shared-agent-worker.test.js server/deepseek-run.test.js`；`node scripts/test-dialogue-history.mjs`；`node scripts/test-dialogue-history-ui.mjs`；`node scripts/test-deepseek-global-context.mjs --mock`；真实部署读工具用 `node scripts/test-shared-worker-live.mjs`（会调用已配置网关）。

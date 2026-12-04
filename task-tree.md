# LLM Task Graph

> 这个文件是大模型和前端共同维护的任务图。节点保存问题空间，边保存节点之间的关系；每条边只连接两个节点。
## ROOT - 建立可共享的大模型任务上下文
- Position: 1758,70
- Size: 400,420
- Completion: 进行中
- Problem: 如何让人类快速看懂、纠正并持续维护大模型的当前工作状态？
- Approach: 把任务树作为人和模型共同使用的认知工作台。因为人需要判断方案是否合理，所以主干说明必要背景、核心问题、解决思路及理由、评价标准和当前结论；底层子树展开必要细节。重要内容在节点内用大白话说清，证据只供核查；模型按当前任务读取，用户可直接纠正、比较和撤销。
- Input:
- Output:
- Metrics: 对照现有界面测定向正确性、中断恢复正确性、纠错发现成本和信任校准；先取得基线，再按任务错误代价设阈值，不预设任意秒数或节点数。
- Notes:
- CodeLoc:
- CurrentResult: 项目方向已从“压缩人要阅读的信息”修正为“降低记忆、搜索和恢复成本，同时保留人的判断、纠错与控制权”；研究证据见 docs/agent-context-research/human-capability-comfort.md。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills:

## N1 - 设计 Markdown 节点格式
- Position: 286,557
- Size: 400,720
- Completion: 已完成
- Problem: Markdown 如何同时保持人可读、Agent 可写和前端可解析？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 短字段、二元边、GraphState、I/O 样例和 versions 分层已固化；契约见 trees/architecture.md A1。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills:

## N2 - 实现可视化图谱编辑器
- Position: 676,557
- Size: 400,420
- Completion: 进行中
- Problem: 如何一眼看清关系并直接编辑，同时保持 Markdown 为唯一数据源？
- Approach:
  - 摘要和宏观节点按核心文字量自适应；排版预留细节高度。
  - 详文保留手动尺寸；连线与缩放读取显示尺寸。
- Input:
- Output: 界面验证：scripts/steps/N2/latest/report.zh.md
- Metrics:
- Notes: 关讨论窗仍生成并入历史；讨论及需求导出已验，fqd盘满待激活
- CodeLoc:
- CurrentResult: 图聊隔离及阅读位置已验，旧草稿不可恢复；跨树12测、范围35测、按钮及队列6测通过。历史及资料11测通过；另4项相邻测试在修复前后均失败。证据：docs/history-entry-20261115/report.zh.md。
- RootCauseAnalysis: 显隐分散在业务回调，Esc关闭和后台更新未匹配窗口状态；现统一监听窗口关闭，恢复失败可重试。
- CaseStudy:
- NextIdea:
- SelectedSkills:

## N4 - 分析本地 skill 仓库与自动调用机制
- Position: 2491,557
- Size: 470,750
- Completion: 已完成
- Problem: 如何从项目、kit 与全局目录自动选择相关且不重复的 skill？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 已按意图召回、来源优先级去重并过滤泛词；N4 实测重复 task-tree-grill 仅保留项目版。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills: codex:skill-creator

## N6 - 节点内多模型协作
- Position: 70,1190
- Size: 400,420
- Completion: 进行中
- Problem: [子树] 节点级多模型对话、检索与持久化如何闭环？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 对话按轮持久化；run 前可自动检索，模型仍可追加 search。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills:
- Folded: true
- SubtreeFile: subtrees/N6-subtree.md
- SubtreeCount: 1

## N10 - 执行顺序视图
- Position: 1281,1190
- Size: 520,640
- Completion: 已完成
- Problem: 如何把执行顺序与关系图分离并保留节点级证据？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 双视图、Inspector 与 drift API 已上线；scripts/*.json 是顺序权威，证据由 scripts/steps 保存。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills:

## N9 - 可移植任务树 Kit 打包
- Position: 810,1190
- Size: 520,640
- Completion: 已完成
- Problem: 如何把任务图能力复制到其它项目且不覆盖既有 AGENTS.md？
- Approach:
- Input:
- Output: SSH说明与实测：docs/remote-ssh.zh.md
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 194的6个IDE已更新；CTMS显示7节点，实测30秒自动刷新正常、无请求失败，13项回归通过。首次加载仍需21.7秒。
- RootCauseAnalysis: 后台4秒探测误当保存失败且恢复后不清除；刷新又引用已删变量，并与首次载入争抢树状态。
- CaseStudy:
- NextIdea:
- SelectedSkills:

## N3 - 让 Codex 同步维护任务图
- Position: 2061,557
- Size: 488,953
- Completion: 进行中
- Problem: 允许多个 Worker 同时修改代码与任务树，冲突由对话协商合并，结果自动应用并只展示进度。
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult:
  - 既有验收交接与返修修复仍保留；新增修复让纯排版不撤销验收，忽略输入按同一候选比较，真实变化仍拦截。148项定向测试通过，完整交付用例只验收一次并保留画布位置；后台回收已能让位于前台执行。5505的原业务交付与整体提速仍须现场核对。
  - 独立验收已取消宿主树维护Hook，普通执行与自定义Hook保留；13项Hook、333项引擎及完整回放通过。验收按候选注册树读取，两项迁移回归通过；原失败任务复用成果验收合入，整体提速未证。见docs/review-hook-scope-20261116/。
  - 进度请求卡住已能自动重连，时钟独立刷新；停止按后台真实清理结果显示，28项定向回归与浏览器故障注入通过。5505已读回原任务停止、候选保留；共享前端已发布，旧网页需刷新一次加载新版。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills:
- Folded: true
- SubtreeFile: subtrees/N3-subtree.md
- SubtreeCount: 3

## N5 - 处理任务树回溯后的文件漂移
- Position: 1671,1190
- Size: 523,640
- Completion: 已完成
- Problem: 树回溯但代码和产物未回滚时，如何避免误判完成或误删文件？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 恢复后的树是权威状态；未表示产物仅作 drift evidence，并按当前节点重新验证。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills: codex:skill-creator, agents:write-a-skill

## ST-P1 - 子树试点A chain-step 审计
- Position: 2881,557
- Size: 380,280
- Completion: 已完成
- Problem: [子树] chain-step 是否泄露后续 Chain？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: P0 redaction 已合入；证据见 docs/subtree-parallel/findings-P1.md。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills:
- Folded: true
- SubtreeFile: subtrees/ST-P1-subtree.md
- SubtreeCount: 1

## ST-P2 - 子树试点B 并行冲突梳理
- Position: 3271,557
- Size: 380,280
- Completion: 已完成
- Problem: [子树] 多 Agent 写树和代码有哪些冲突点？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 写集冲突清单已完成；证据见 docs/subtree-parallel/findings-P2.md。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea: 现在的多模型的协作，是否能自主和其他的并行的执行的节点进行协调，自动的互相交流？互相发消息等等的？如果不行的话，设置当需要不同的节点互相传递信息或者互相协作的时候 ，就自动找对应的节点进行交流，记得要能完成的是一开始就要给到不同的节点现在找做什么，要不然节点就不知道要和哪一个节点进行对话了
- SelectedSkills:
- Folded: true
- SubtreeFile: subtrees/ST-P2-subtree.md
- SubtreeCount: 1

## N11 - 重构多树上下文与 Agent 维护闭环
- Position: 2061,1190
- Size: 0,720
- Completion: 进行中
- Problem: 如何让人借助任务图舒适地形成局面感、恢复上下文并保持对模型的控制？
- Approach: 方法树管长期目标与当前结论；支撑树管背景约束；架构树管稳定契约。每轮先由总控按树拆成可验收独立分支，临时任务只进运行树；Worker 隔离执行，总控持续派发、汇总并在审核边界协调。
- Input:
- Output: 界面与回归：public/、scripts/。
- Metrics: 方向清晰、分支独立、切换可恢复。
- Notes:
- CodeLoc:
- CurrentResult: 已分树；待验。
- RootCauseAnalysis: 切换串行。
- CaseStudy:
- NextIdea: 实测两支并行，核对主树不污染。
- SelectedSkills:

## N7 - 集成 Markdown 知识库检索面板
- Position: 419,1190
- Size: 520,420
- Completion: 已完成
- Problem: 如何索引本地 Markdown、检索/问答并把证据送入节点级多模型？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 向量+词法检索、path 去重和预检索已上线；侧栏 1133px 内容可完整滚动并显示检索区，自动化回归通过；真实知识库使用体验待反馈。
- RootCauseAnalysis:
- CaseStudy:
- NextIdea:
- SelectedSkills:

## N12 - 让 Agent 直接调用任务图
- Position: 2491,1190
- Size: 0,720
- Completion: 已完成
- Problem: 如何让 Agent 结构化读写任务图，并让图界面反向续接 Codex 会话？
- Approach:
- Input:
- Output:
- Metrics:
- Notes:
- CodeLoc:
- CurrentResult: 新版 README 演示已发布并通过远端播放校验；仍待真实观众比较理解与采用，采用目标不能宣称达到。
- RootCauseAnalysis: 01 与旧 03 的叙事都按界面字段分段，读者感知重复；应按叙事功能分工。
- CaseStudy:
- NextIdea:
- SelectedSkills:

# GraphState
- Current: N3
- Next: ST-P2
- NextPlan: 重新打开任务图（Ctrl+F5）后验证：节点 × 在九宫格右上角；点 ⤓ 关系图/流程图 下载 SVG 并用 Inkscape/浏览器打开确认文字完整。

# Edges

## E1 - schema 支撑共享状态。

- Endpoints: ROOT, N1
- LabelOffset:
- Label: schema 支撑共享状态。
- Notes:

## E2 - 编辑器呈现并修改共享状态。

- Endpoints: ROOT, N2
- LabelOffset:
- Label: 编辑器呈现并修改共享状态。
- Notes:

## E3 - Agent 维护协议。

- Endpoints: ROOT, N3
- LabelOffset:
- Label: Agent 维护协议。
- Notes:

## E4 - 节点意图路由 skill。

- Endpoints: ROOT, N4
- LabelOffset:
- Label: 节点意图路由 skill。
- Notes:

## E6 - 节点级多模型交互。

- Endpoints: N2, N6
- LabelOffset:
- Label: 节点级多模型交互。
- Notes:

## E7 - 本地知识进入节点上下文。

- Endpoints: N2, N7
- LabelOffset:
- Label: 本地知识进入节点上下文。
- Notes:

## E8 - 检索结果进入多模型分析。

- Endpoints: N6, N7
- LabelOffset:
- Label: 检索结果进入多模型分析。
- Notes:

## E10 - 关系与执行顺序分离。

- Endpoints: N2, N10
- LabelOffset:
- Label: 关系与执行顺序分离。
- Notes:

## E9 - 编辑器能力可分发。

- Endpoints: N2, N9
- LabelOffset:
- Label: 编辑器能力可分发。
- Notes:

## E11 - Agent 协议随 kit 分发。

- Endpoints: N3, N9
- LabelOffset:
- Label: Agent 协议随 kit 分发。
- Notes:

## E5 - restore 后按树重新验证。

- Endpoints: N3, N5
- LabelOffset:
- Label: restore 后按树重新验证。
- Notes:

## E-ST-P1 - chain 上下文审计。

- Endpoints: ROOT, ST-P1
- LabelOffset:
- Label: chain 上下文审计。
- Notes:

## E-ST-P2 - 并行冲突试点。

- Endpoints: ROOT, ST-P2
- LabelOffset:
- Label: 并行冲突试点。
- Notes:

## E12 - 从长提示转为逐轮闭环。

- Endpoints: N3, N11
- LabelOffset:
- Label: 从长提示转为逐轮闭环。
- Notes:

## E13 - flow 与逐轮维护分层。

- Endpoints: N10, N11
- LabelOffset:
- Label: flow 与逐轮维护分层。
- Notes:

## E14 - MCP 复用备份、门禁和 flow。

- Endpoints: N11, N12
- LabelOffset:
- Label: MCP 复用备份、门禁和 flow。
- Notes:

## E15 - 提示协议由工具执行。

- Endpoints: N3, N12
- LabelOffset:
- Label: 提示协议由工具执行。
- Notes:

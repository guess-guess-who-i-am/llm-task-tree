# 子树迁移后的最终验收与恢复

## 根因与实际案例

2026-10-17，人物建模项目将 `subtrees/people-tree.md` 删除，迁为 `trees/people.md`，并同步 `task-trees.json`。Git 候选中有新树和建树脚本；最后模型检查已返回判定，宿主却遍历 `git diff --name-only` 的所有路径，对已删除的旧树执行 `readFile`，在 `review.tree-assert` 抛出 ENOENT。错误发生在写入主项目之前，所以主界面仍显示旧树，成果实际保留在隔离目录中。

同一盲读同时存在于直接节点执行和并行协调器；此外，启用 Git 重命名检测时，`--name-only` 仅给出新路径，交付可能只新增目的文件而没有删除旧文件。最终应用期间，若用户又改了待删除的树，原实现也会尝试读取不存在的候选内容。

## 修复边界

- 两种执行统一调用 `assertWorkspaceTreeFiles`，校验候选实际存在的树。删除/迁移允许通过；主树删除、注册入口及存续树节点仍引用被删除文件则明确失败，保留候选。普通证据文字和 versions 备份不算活动引用。
- 变更清单使用 `--no-renames --name-only`，把迁移当成旧路径删除和新路径新增，提交、检查、应用保留两端。
- 并发更新待删除树时使候选失效并刷新基线，不盲读、不覆盖用户新改动。
- 错误明确区分 `TREE_REFERENCE_MISSING`、`tree-validation` 和 `tree-reference`，跨重启保留这些诊断字段，不归因于网关。
- 最终验收失败后，留空点击发送复用原 `resumeRunId` 和已完成 Worker 的 checkpoint，仅续接整合验收。新要求/编辑重发仍是新执行；不会自动循环重试一个已被明确否决的任务。

## 验证

修改前先复现：合法迁移报 ENOENT、纯重命名漏删旧路径、删除与并发编辑冲突误报 ENOENT、手动续验返回409和前端漏发续验ID。修复后验证真实临时 Git 工作区、实际 IDE HTTP 路由、本地协议网关及前端消息构造；模型网关替身仅验证协议和持久化，不代表真实模型的业务质量。

主要回归：direct-node-workspace、codex-parallel-integration、parallel-worktree-runtime、node-completion-review、execution-recovery-http、node-task-detail、review-lifecycle-http、single-final-review-http、dialogue-state。

参考：[Git diff 官方文档](https://git-scm.com/docs/git-diff)（删除、重命名、`--no-renames` 与变更路径）、[Stack Overflow](https://stackoverflow.com/questions/79861067/list-git-staged-files-relative-to-current-directory)（Git路径清单的过滤与语义）。不能把所有 ENOENT 忽略；允许删除的前提是现行入口与树索引不再依赖旧文件。

## 真实项目恢复结果

通过 5505 服务的原 `resumeRunId` 续接已完成 Worker 的 checkpoint，原执行最终状态 `completed`，判定 `pass`，24 个文件已合入；重启服务后状态及交付回执仍在。恢复时相对当前项目有真实合并冲突，先按任务意图解决，再唯一最终检查；没有把旧检查直接冒充为新基线的通过。

本次冲突处理 115.703 秒；唯一最终检查 61.945 秒；候选树校验 224 毫秒，提交检查修复 65 毫秒。恢复耗时来自处理基线差异和真实模型响应，不能把它宣传成瞬时恢复。

实际主项目的 `trees/people.md` 与注册入口存在，51 节点（34 人、16 群、根节点）、74 条边，重复 ID 与悬空边均为零；`python3 tests/test_build_people.py` 合成数据自检通过。`/api/tree?tree=people` 返回200；实际浏览器显示51节点与74边，控制台无 error。用户可从项目内的树选择菜单打开「人物树（真实人物）」。这些验证只证明文件、注册、渲染和生成器链路恢复，不证明人物推断已被真实人物验证。

## N3 实际保存回执

以下仅转录 `/api/tree/agent-subtree-node-patch` 的持久化 changes。节点与边未增删，GraphState 和流程顺序未变。

CurrentResult 旧值：最终检查错误已按任务树维护、普通 Hook 阻塞、Hook 执行异常、模型响应超时、上下文异常和检查中断分类；保留错误码、阶段、Hook 来源、维护问题码和原始证据。源码定向回归169项通过，Kit与插件各140项通过；未提交验收旁白会立即失败收尾，不再无限等待。

→ 新值：子树迁移交付已修复，直接执行与并行共用校验；重命名两端、并发删除和失败续验均已回归。真实人物树已恢复，51节点、74边及24文件合入，生成器自检通过；详见 docs/tree-migration-delivery-repair.zh.md。人物推断仍待真实验证。

RootCauseAnalysis 旧值：最终检查异常跨越 DeepSeek、直接执行和并行协调器时，错误对象的非枚举字段及 Hook 报告被丢失，所有边界遂复用“检查修复失败”文案。现由统一错误契约在产生边界复制诊断字段，消费者按 failureCategory 展示，不再把维护欠项冒称产物或 API 失败。

→ 新值：宿主把Git已删除树路径当作现存文件读取，模型检查通过后仍报ENOENT；重命名清单又可能遗漏源路径，点击继续则新开执行而未复用成果。现按候选实际状态校验引用，保留迁移两端并复用完成的工作区续验。

NextIdea 旧值：在空闲的5518与5505服务加载统一错误契约后，用一次真实维护欠项和一次普通Hook阻塞请求确认界面分类与候选保留行为。

→ 新值：后续真实任务观察树迁移、并发编辑与失败续验是否保持完整交付；细节按修复文档回查。

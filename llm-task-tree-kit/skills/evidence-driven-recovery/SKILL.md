---
name: evidence-driven-recovery
description: 执行受阻、同一失败反复出现或现有方法无效且原因不明时，从实际证据产生竞争假设和不同解决方法，用可区分的小实验选择路线。明确修法的普通错误直接修；不用于例行验收或每轮反思。
---

# 用证据换路线，继续完成原任务

## 用户原话（英文翻译）

> “After getting blocked, can we split into five different directions to see how to solve these problems? Explore in parallel instead of serially.”
> “How can we explore different methods? Don't make them up arbitrarily. Check whether there are skills or experts we can use.”
> “Then use them properly and put them into the IDE.”

## 从失败中找能区分的方法

先复用原目标、确切输入、失败工具回执和已否定路线；区分已观察到的事实与根因猜测。错误文本相同不代表根因相同。原因明确就直接修，不为套流程开调查。

原因不明时，用现有证据、相似实现或针对性资料形成竞争假设。每条候选简要交代：依据的回执或原文、怀疑的机制、准备改变什么、预期观察、什么结果能推翻它，以及最小的区分实验。尚无来源的想法可以作为待验证假设，不能写成已确认结论；只补查会改变下一步选择的缺口。

输入、环境、接口是排查维度，不是现成的解决方法。先判断候选是否改变了机制，或是否能产生不同的可观察预测；同一假设换措辞、换命令外观、重复读取不算新方向。若怀疑参数边界，参数变化必须对应明确预测。多个原因可以同时存在，证据不足时保留未知，不由投票宣布根因。

例如工具一直运行：子进程未退出可以查进程树和等待对象；输出堵塞可以用相同负载比较持续消费与不消费输出；完成事件丢失可以核对进程实际退出与宿主事件时序。这是待检验的三种机制，不能仅凭“运行很久”就认定其中之一。

优先选择能排除候选的便宜实验，而不是让每个候选先完整重写。保持原输入与成功标准，每次只改变要检验的条件；资源竞争会污染耗时比较时分开测。比较方案最终看原任务完成情况、端到端时间、模型轮数和完整token（含探索、交接、返修及复验），不能只看探针快不快。

## 按问题找技能和专家

现有上下文或父任务已有适用方法时直接复用；缺少对应知识才通过本轮注册的skills_list按当前机制检索，skills_read读选中的真实入口，并向用户说明使用的专家。候选名称不等于已安装，更不等于已验证；无这些工具时使用已有资料与实际可用工具，不编造调用。

- 系统排错用于定位输入到输出的第一处分歧；hypothesis-generation用于组织证据、竞争假设和证伪实验；scientific-brainstorming只在缺少不同思路时补候选，再查证。
- 涉及速度与成本取舍时可找performance-testing-expert；涉及多次随机实验的可比性时可找experiment-tracking-manager。不是每次都需这些专家，不把固定统计显著性、网页SLA或角色模板变成原任务的新门槛。
- 原始专家按真实入口及可用工具执行；若其工作流不适用就换合适的方法，不以读过角色说明冒充专家已完成验证。

## 并行探索后接回交付

使用本轮实际注册的task_tree_split_work或task_tree_plan_execute派发可独立核验的候选；优先五路，只有真实且有用的方向才启动，少于五路不凑人。没有分工工具时仍可使用这些方法，不声称已并行。已存在的探索先消费结果，不重复派发。

sharedContract共享原目标、证据和否定路线，各路instruction写自己的机制与实验，各交独立证据路径。共享写入和同一外部副作用保持单一负责人。分工会结束父会话，因此同计划安排实际修复后继，用inputPaths和dependsOn接收需要的证据，选择路线、修改原成果并验证原目标。证据采集完成不能代替任务完成。

沿用正常执行轮次，无固定搜索次数、额外反思轮或新验收Agent。只能外部提供的真人记录、私有真值等不能制造；记录实际尝试、保留成果和恢复条件。

## 方法依据与边界

这是面向IDE执行受阻的精简方法，不是整包引入第三方技能及其报告要求。

- Tree of Thoughts，NeurIPS 2023：[论文](https://arxiv.org/abs/2305.10601)、[官方实现](https://github.com/princeton-nlp/tree-of-thought-llm)。借鉴候选生成、评价、选择及回退；原文只验证三个任务且搜索增加API成本，不能推出五路最优或本IDE已提速。
- Reflexion，NeurIPS 2023：[论文](https://arxiv.org/abs/2303.11366)。借鉴反馈复用；不额外引入专用语言反思回合。
- 已核对K-Dense的hypothesis-generation与scientific-brainstorming原文：借鉴可证伪假设、可区分实验和候选发散；未复制其长报告、图像生成或推广流程。

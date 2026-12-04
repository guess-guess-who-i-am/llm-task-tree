---
name: task-tree-subtree-run
description: Run authorized parallel subtree work while preserving stable business topics and explicit execution scopes. Use for subtree Workers; do not use without an assigned subtree task.
---

# 并行子树执行

子树按实际问题归属，执行分支按运行记录归属。两者不必一一新增：再次修改同一主题，应更新其已有节点和所属子树，保留原节点 ID，不为本轮编辑、整体修改、返修或分工另造内容容器。

先复用已提供的主树目录和来源节点。需要细节时读取该主题的真实子树；跨主题改动可按本次任务读取相关节点，不无条件读取全部子树，也不因资料位于另一子树就禁止核对。不能只按相似标题覆盖内容。

本轮有执行 scope 时，按其 target/writable 节点执行；没有 scope 时，按用户最新要求和所分配任务操作。保持全局 GraphState 焦点。确有独立问题、输入输出和完成依据的新主题才能新增节点，挂在所属主题下；被替代的内容应原位更正或按明确整理范围归并。

IDE 自动执行时，业务改动直接保存到隔离工作区中的真实主题文件，由宿主按实际 Git 变更整合。P_ 执行树由宿主记录状态，从运行窗口打开，不要求 Worker 把业务内容另写进去，也不要求用户手动展开才合入。

用户明确采用手工分包时，按实际分配的子树范围保存；展开/折叠只是内容存储与画布操作，不代表本轮执行完成。工具写入回执才是已保存依据。

## 用户原话

“相同的内容都类似归纳在一起”
“这一次编辑的流程或者下一次编辑流程这种东西就不应该直接单独加一个节点”

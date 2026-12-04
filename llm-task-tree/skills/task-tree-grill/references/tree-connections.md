# 新树、子树与工作区接入

只在创建独立树、展开子树或修复“文件存在但界面找不到”时读取。普通节点字段修改沿用原工具，不加载本说明。

## 用户原意（英文翻译）

> When agents write subtrees, they should really be connected to the IDE. If they create a new independent tree, it should appear in the top tree selector. Include these operations in the tree usage instructions. The project selector should also include local workspaces using task trees, such as 建模世界.

## 先区分三件事

项目是一个工作目录；独立树是项目内有自己节点和焦点的图，登记在 task-trees.json 后出现在顶部树下拉框；子树是父节点的细化，父节点的 SubtreeFile 指向它，用“去到子树／返回主树”切换。新树不会自动改变用户的活动方法树，子树不需要另外登记为独立树。

## 新建独立树

调用 task_tree_registry(action=create,id,title,role,path,markdown)。例如：

```json
{"action":"create","id":"people","title":"人物关系","role":"method","path":"trees/people.md","markdown":"# LLM Task Graph\n\n## ROOT - 我与接触的人\n- Problem: 如何根据真实观察维护人物关系？\n- Metrics: 每项判断区分事实与推测。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n"}
```

markdown 可省略，宿主会建立初始树。传入时用完整节点、GraphState、Edges，保持节点→GraphState→Edges顺序。工具不会覆盖已有正文。返回 treeId、path、url 和 registry 后，新树已接入；后续 task_tree_read、task_tree_node、task_tree_write、task_tree_subtree 带 treeId="people"，不能把 people 当 nodeId，也不能误改原树的同名 ROOT。

已生成独立树文件但尚未登记时，使用：

```json
{"action":"register","id":"people","title":"人物关系","role":"method","path":"trees/people.md"}
```

register 读取现有正文、不新建或覆盖文件。task_tree_registry(action=list) 返回当前项目树列表。宿主也会发现 trees/ 下未登记的完整独立图，作为参考树补入列表；显式登记能保留准确名称和用途。普通说明文档及带 Fold root 的子树不会因此变成独立树。文件删除、版本恢复和工作区合并仍以实际树和注册表为准。

## 将当前节点展开为子树

```json
{"action":"write","treeId":"people","path":"subtrees/people-ROOT.md","foldRoot":"ROOT","reason":"细化人物资料","markdown":"# LLM Task Graph Subtree\n> Fold root: ROOT\n\n## ROOT - 我与接触的人\n\n## PERSON_A - 示例人物\n- Problem: 哪些观察已得到确认？\n- NextIdea: 记录一条用户提供的真实观察。\n\n# GraphState\n- Current: ROOT\n- Next: PERSON_A\n\n# Edges\n## E_PERSON - 人物\n- Endpoints: ROOT, PERSON_A\n"}
```

该参数传给 task_tree_subtree。write 同时保存子树并在指定父树建立 Folded/SubtreeFile 索引，不能只用文件写入工具保存一份 Markdown 就宣称已接入。不要把子树正文送给主树 task_tree_write(markdown)。read 读取已有子树；sync_stub 重新同步父索引时也带正确 treeId。使用实际回执中的 changes、childCount 和 addedNodeIds 描述结果，不重复计算索引根。

## 项目切换与验收

顶部项目按钮切换工作目录；旁边树下拉框切换当前项目的独立树；父节点按钮进入子树。菜单从本机使用记录、macOS 已安装项目服务和桌面／文稿等有限目录发现真实工作区，不启动所有项目，也不遍历项目内容。

完成标准是：独立树在列表中存在且正文可读；子树的正确父节点持有有效 SubtreeFile，子树包含折叠根和连通的二元边。使用工具返回的登记和落盘回执即可，除非错误或不一致，不额外开 LLM 检查回合。隔离 Worker 的创建/登记先发生在自己的工作区，宿主 Git 整合后才出现在主项目菜单，勿声称已直接修改主项目。

没有 MCP 工具时，用当前工作区服务的 GET /api/trees 和 POST /api/trees；register 时传 registerExisting=true。创建也可直接带 markdown。不要猜测其它工作区的固定端口；不要用 live 主项目服务绕过隔离工作区。

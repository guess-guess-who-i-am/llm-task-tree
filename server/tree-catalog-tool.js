// Shared by the web model bridge and MCP: every agent sees the same contract.
export const TREE_CATALOG_TOOL = {
  name:'task_tree_registry',
  description:'任务默认归属启动它的来源树：丰富当前任务应在原节点下增加节点或链接子树，让原树直接显示成果；不要另建独立汇报树。用户明确要求另一棵独立树时，才管理独立树下拉框：list 列出已接入树；create 新建独立树并登记，可直接传完整 markdown；register 接入已有独立树文件或修改其登记，不覆盖正文。用户明确要求独立的实验结果、需求和报告树时不设置 temporary；例如 create,id="results",title="实验对比",role="experiments"。误隐藏的树用 register,id="results",title="实验对比",path="trees/results.md",runtimeKind="user" 恢复可见，不必手改注册文件或重建正文。独立树用 trees/<id>.md，返回 treeId、path、url；再用 task_tree_read/write(treeId,...) 编辑。扩展当前节点应改用 task_tree_subtree(write,foldRoot,path,markdown)，它会同时链接父节点；不要把子树单独登记成重复的独立树。不会切换用户活动树。完整示例见 llm-task-tree/skills/task-tree-grill/references/tree-connections.md。',
  parameters:{type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['list','create','register']},
    id:{type:'string',description:'独立树 ID，例如 people'},title:{type:'string',description:'简洁中文树名'},
    path:{type:'string',description:'项目内相对路径，例如 trees/people.md'},
    role:{type:'string',enum:['method','background','architecture','experiments','reference']},
    description:{type:'string'},userRequested:{type:'boolean',description:'由 IDE 用户创建界面填写，记录树的来源；Agent 不得自行推断或设置'},
    runtimeKind:{type:'string',enum:['temporary','user'],description:'普通用户成果树省略或填 user；user 也用于清除原 temporary 隐藏标记。temporary 仅临时内部树使用，会从普通树列表隐藏'},
    markdown:{type:'string',description:'仅 create 可用：完整独立树正文，含节点、GraphState、Edges；省略则建初始树'},
    reason:{type:'string'}
  }}
};

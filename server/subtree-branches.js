import {readSubtreeDocument,renderSubtreeDocument} from './subtree-fold.js';
import {patchNodeFields} from './tree-node-patch.js';

export const SUBTREE_CHILDREN_SCHEMA={type:'array',minItems:1,description:'在当前主题下增加有名称的独立子问题；无需生成整棵Markdown。保留原子节点和成果，自动连接父节点。',items:{type:'object',required:['id','title'],additionalProperties:false,properties:{id:{type:'string',pattern:'^[A-Za-z0-9_-]+$'},title:{type:'string',minLength:1,description:'具体主题，例如预约冲突检查，不能只写子树、新节点或任务编号。'},fields:{type:'object',additionalProperties:{type:'string'}}}}};

export function buildSubtreeBranches(current,{rootId,previous='',children,title}={}) {
  if(!Array.isArray(children)||!children.length)throw new Error('children 需要至少一个有标题的子节点');
  const parent=readSubtreeDocument(current).nodes.find(node=>node.id===rootId);
  if(!parent)throw new Error(`父画布没有节点 ${rootId}`);
  let doc=previous?readSubtreeDocument(previous):{
    prefix:`# LLM Task Graph Subtree\n\n> Fold root: ${rootId}\n`,
    nodes:[parent],edges:[],state:`# GraphState\n- Current: ${rootId}\n- Next: ${rootId}\n`
  };
  if(title!==undefined){
    if(typeof title!=='string'||!title.trim()||/[\r\n]/.test(title)||/^(?:子树|分支|新节点|未命名|subtree|branch|untitled)$/i.test(title.trim()))throw new Error('根标题必须是具体主题');
    const root=doc.nodes.find(node=>node.id===rootId);
    if(!root)throw new Error(`子树缺少根 ${rootId}`);
    root.title=title.trim();root.raw=root.raw.replace(/^##[^\n]*/,()=>`## ${rootId} - ${root.title}`);
  }
  const requested=new Set();
  for(const child of children){
    const id=String(child?.id||''),title=String(child?.title||'').trim();
    if(!/^[A-Za-z0-9_-]+$/.test(id)||id===rootId||requested.has(id))throw new Error('子节点ID必须有效、唯一且不同于父节点');
    requested.add(id);
    if(!title||/[\r\n]/.test(title)||/^(?:子树|分支|新节点|未命名|任务|subtree|branch|untitled)(?:\s*[-_\d]+)?$/i.test(title)||title===id)throw new Error(`请为 ${id} 填写具体主题标题`);
    const fields=child.fields??{};
    if(typeof fields!=='object'||Array.isArray(fields)||Object.entries(fields).some(([key,value])=>! /^(Completion|Problem|Approach|Input|Output|Metrics|Notes|CodeLoc|CurrentResult|RootCauseAnalysis|CaseStudy|NextIdea|SelectedSkills)$/.test(key)||typeof value!=='string'))throw new Error('子节点fields只能包含节点语义字段');
    const old=doc.nodes.find(node=>node.id===id);
    let raw=old?.raw||`## ${id} - ${title}\n- Completion: 未开始\n`;
    raw=raw.replace(/^##[^\n]*/,()=>`## ${id} - ${title}`);
    raw=patchNodeFields(raw,id,fields).markdown;
    if(old)Object.assign(old,{title,raw});else doc.nodes.push({id,title,raw,kind:'node'});
    // Replaying the same request is an update, never a second branch or edge.
    if(!doc.edges.some(edge=>edge.endpoints.includes(rootId)&&edge.endpoints.includes(id))&&!old){
      let edgeId=`E_${rootId}_${id}`,suffix=2;
      const base=edgeId;
      while(doc.edges.some(edge=>edge.id===edgeId))edgeId=`${base}_${suffix++}`;
      doc.edges.push({id:edgeId,title,endpoints:[rootId,id],raw:`## ${edgeId} - ${title}\n- Endpoints: ${rootId}, ${id}\n- Label: 子问题\n`,kind:'edge'});
    }
  }
  return renderSubtreeDocument(doc,doc.nodes,doc.edges);
}

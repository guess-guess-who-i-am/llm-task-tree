import {createHash} from 'node:crypto';
import {readSubtreeDocument,renderSubtreeDocument} from './subtree-fold.js';
import {parseTreeNodeFields} from './tree-quality.js';
import {patchNodeFields} from './tree-node-patch.js';

export const membershipRevision=(parent,child)=>createHash('sha256').update(JSON.stringify([parent,child])).digest('hex');
const stripIndex=node=>({...node,raw:node.raw.replace(/^-\s+(Folded|SubtreeFile|SubtreeCount):[^\n]*(?:\n|$)/gm,'')});
const rootOf=doc=>doc.nodes.find(n=>n.id==='ROOT')?.id||doc.nodes[0]?.id;
function documents(parent,child,rootId){
  const main=readSubtreeDocument(parent), root=main.nodes.find(n=>n.id===rootId);
  if(!root)throw Error(`当前画布没有节点 ${rootId}`);
  const sub=child?readSubtreeDocument(child):{prefix:`# LLM Task Graph Subtree\n\n> Fold root: ${rootId}\n`,nodes:[stripIndex(root)],edges:[],state:`# GraphState\n- Current: ${rootId}\n- Next: ${rootId}\n- NextPlan:\n`};
  if(child&&(!sub.nodes.some(n=>n.id===rootId)||child.match(/^>\s*Fold root:\s*(\S+)/m)?.[1]!==rootId))throw Error('子树文件不属于所选节点');
  const duplicate=sub.nodes.find(n=>n.id!==rootId&&main.nodes.some(m=>m.id===n.id));
  if(duplicate)throw Error(`节点 ${duplicate.id} 同时存在两处，请先解决重复内容，不能静默覆盖`);
  return {main,sub};
}
export function readSubtreeMembership(parent,child,{rootId,path}={}){
  const {main,sub}=documents(parent,child,rootId), mainRoot=rootOf(main);
  const suggested=new Set();
  if(!child){
    const adjacency=globalThis.TaskTreeLayout.buildSpanningTreeAdjacency({nodeIds:new Set(main.nodes.map(n=>n.id)),edges:main.edges,rootId:mainRoot});
    const queue=[rootId];
    for(let i=0;i<queue.length;i++){const id=queue[i];if(suggested.has(id))continue;suggested.add(id);queue.push(...(adjacency.get(id)||[]));}
  }
  const records=(doc,location)=>doc.nodes.filter(n=>n.id!==rootId).map(n=>{
    const fields=parseTreeNodeFields(n.raw)[0]?.fields||{};
    return {id:n.id,title:n.title,location,selected:location==='child'||suggested.has(n.id),
      locked:location==='parent'&&n.id===mainRoot,folded:Boolean(fields.SubtreeFile?.trim()),
      problem:String(fields.Problem||'').trim().slice(0,160)};
  });
  return {rootId,path,revision:membershipRevision(parent,child),nodes:[...records(sub,'child'),...records(main,'parent')],hasSubtree:Boolean(child)};
}
function uniqueEdges(edges){
  const used=new Set();return edges.map(edge=>{
    let id=edge.id,i=2;while(used.has(id))id=`${edge.id}_move_${i++}`;used.add(id);
    return id===edge.id?edge:{...edge,id,raw:edge.raw.replace(/^##\s+\S+/,()=>`## ${id}`)};
  });
}
export function planSubtreeMembership(parent,child,{rootId,path,childNodeIds}={}){
  const {main,sub}=documents(parent,child,rootId);
  if(!Array.isArray(childNodeIds)||childNodeIds.some(id=>typeof id!=='string')||new Set(childNodeIds).size!==childNodeIds.length)throw Error('childNodeIds 必须是无重复节点 ID 的数组');
  const all=new Map([...main.nodes,...sub.nodes].map(n=>[n.id,n]));
  const selected=new Set(childNodeIds);selected.add(rootId);
  for(const id of selected)if(!all.has(id))throw Error(`找不到节点 ${id}`);
  const mainRoot=rootOf(main);
  if(mainRoot!==rootId&&selected.has(mainRoot))throw Error('不能把当前画布的根移入子树');
  const outside=new Set([...all.keys()].filter(id=>!selected.has(id)||id===rootId));
  const allEdges=[...main.edges,...sub.edges];
  const blockers=[];
  for(const e of allEdges){
    if(e.endpoints.some(id=>!all.has(id)))throw Error(`关系 ${e.id} 引用不存在的节点`);
    if(!e.endpoints.every(id=>selected.has(id))&&!e.endpoints.every(id=>outside.has(id)))
      blockers.push(`关系 ${e.id}（${e.endpoints.map(id=>`${all.get(id).title} · ${id}`).join(' ↔ ')}）跨越所选范围；请把两端放在同一画布，或先调整这条关系。`);
  }
  const internal=allEdges.filter(e=>e.endpoints.every(id=>selected.has(id)));
  const neighbours=new Map([...selected].map(id=>[id,[]]));
  for(const {endpoints:[a,b]} of internal){neighbours.get(a).push(b);neighbours.get(b).push(a);}
  const seen=new Set(),queue=[rootId];for(let i=0;i<queue.length;i++){const id=queue[i];if(seen.has(id))continue;seen.add(id);queue.push(...neighbours.get(id));}
  const disconnected=[...selected].filter(id=>!seen.has(id));
  if(disconnected.length)blockers.push(`这些节点与子树根没有内部关系：${disconnected.join('、')}。请一并选择连接它们的节点，或先补充关系。`);
  const movedIn=main.nodes.filter(n=>n.id!==rootId&&selected.has(n.id)).map(n=>n.id);
  const movedOut=sub.nodes.filter(n=>n.id!==rootId&&!selected.has(n.id)).map(n=>n.id);
  const focusIds=state=>[...state.matchAll(/^-\s+(?:Current|Next|Chain|ChainForceNext):[^\S\r\n]*([^\r\n]*)/gm)].flatMap(m=>m[1].split(/[\s,，]+/)).filter(Boolean);
  for(const [label,state,moved,direction] of [['子树',sub.state,movedOut,'移出'],['外层画布',main.state,movedIn,'移入']]){
    const focused=focusIds(state),movingFocus=moved.filter(id=>focused.includes(id));
    if(movingFocus.length)blockers.push(`${label}当前焦点或执行链仍引用 ${movingFocus.join('、')}；请先在${label}调整焦点或执行链，再${direction}，避免执行目标失效。`);
  }
  const parentNodes=main.nodes.filter(n=>outside.has(n.id));
  parentNodes.push(...sub.nodes.filter(n=>n.id!==rootId&&outside.has(n.id)));
  const childNodes=[stripIndex(sub.nodes.find(n=>n.id===rootId)),...[...all.values()].filter(n=>n.id!==rootId&&selected.has(n.id))];
  let parentMarkdown=renderSubtreeDocument(main,parentNodes,uniqueEdges(allEdges.filter(e=>e.endpoints.every(id=>outside.has(id)))));
  parentMarkdown=patchNodeFields(parentMarkdown,rootId,{Folded:'true',SubtreeFile:path,SubtreeCount:String(selected.size)}).markdown;
  return {ok:!blockers.length,blockers,movedIn,movedOut,childCount:selected.size-1,
    parentMarkdown,childMarkdown:renderSubtreeDocument(sub,childNodes,uniqueEdges(internal))};
}

/** Read-only semantic presentation shared by live, widget and offline views. */
(function(root){
  const text=value=>String(value||'').replace(/\s+/g,' ').trim();
  const generic=value=>!text(value)||/^[<＜]\s*填写[^>＞]*[>＞]$|^(?:子树|分支|新节点|未命名(?:节点)?|本轮并行任务|执行分支|subtree|branch|untitled)(?:\s*[-_\d]+)?$/i.test(text(value))||/的执行分支$/.test(text(value));
  const boilerplate=value=>/^(?:本轮已交付|本轮 \d+ 个分支|宿主正在推进|本支已交棒|本分支已实施|尚未执行|如何完成本轮目标|进入各分支子树)/.test(text(value));
  function overview(node,{children=[],rootNode}={}){
    const topics=children.filter(n=>n.id!==node.id&&!generic(n.title));
    const ownProblem=text(rootNode?.problem)||text(node.problem);
    const childTitle=topics.map(n=>text(n.title).replace(/^(?:续接[：:]\s*)+/,''));
    const title=rootNode&&!generic(rootNode.title)?text(rootNode.title)
      :!generic(node.title)?text(node.title)
      :childTitle.length?childTitle.slice(0,2).join(' · ')
      :ownProblem&&!boilerplate(ownProblem)?ownProblem.replace(/^[如怎]何(?:让|使|将)?/,'').replace(/[？?]$/,'')
      :'待补充主题';
    const candidates=[rootNode?.currentResult,node.currentResult,rootNode?.problem,node.problem,node.approach];
    const summary=candidates.map(text).find(value=>value&&value!==title&&!boilerplate(value)&&!/^子主题[：:]/.test(value))||'';
    return {title,summary,problem:ownProblem||childTitle.join('；'),topics:childTitle};
  }
  function transparentChild(parsed,rootId){
    const facts=['problem','approach','input','output','metrics','notes','currentResult','nextIdea'];
    if(parsed.nodes.length===1&&!parsed.edges.length&&parsed.nodes[0].id===rootId&&parsed.nodes[0].subtreeFile&&!parsed.graphState?.chain){
      const node=parsed.nodes[0];
      return facts.some(key=>text(node[key])&&!boilerplate(node[key]))?null:node;
    }
    if(parsed.nodes.length!==2||parsed.edges.length!==1||parsed.graphState?.chain)return null;
    const parent=parsed.nodes.find(n=>n.id===rootId),child=parsed.nodes.find(n=>n.id!==rootId);
    if(!parent||!child?.subtreeFile||!parsed.edges[0].endpoints?.includes(rootId)||!parsed.edges[0].endpoints?.includes(child.id))return null;
    const distinct=facts.some(key=>text(parent[key])&&!boilerplate(parent[key])&&text(parent[key])!==text(child[key]));
    return !distinct&&(generic(parent.title)||text(parent.title)===text(child.title))?child:null;
  }
  root.TaskTreePresentation={overview,transparentChild,generic};
})(typeof globalThis!=='undefined'?globalThis:this);

import path from 'node:path';
import {loadTreeRegistry,findTree} from './tree-registry.js';
import {readLinkedTreeFiles} from './tree-node-location.js';

// The execution path is a host contract. Never silently fall back to the main
// tree when a folded, unregistered branch or runtime tree was assigned.
export async function resolveExecutionTree({projectRoot,activeTreeId='',executionTreeFile='',executionNodeId=''}) {
  const registry=await loadTreeRegistry({projectRoot,registryFile:path.join(projectRoot,'task-trees.json'),create:false});
  if(!executionTreeFile)return findTree(registry,activeTreeId||registry.activeMethod,{includeRuntime:true});
  const root=path.resolve(projectRoot),file=path.resolve(root,executionTreeFile);
  const relative=path.relative(root,file).replaceAll(path.sep,'/');
  if(!relative || relative==='..'||relative.startsWith('../')||path.isAbsolute(relative)||!relative.endsWith('.md'))
    throw new Error('执行树必须是项目内 Markdown 文件，不能退回其它树');
  const registered=[...(registry.trees||[]),...(registry.runtimeTrees||[])].find(tree=>tree.path===relative);
  // Registration controls user-visible tree selection, not whether the exact
  // assigned execution subtree can contain folded descendants. The Worker and
  // its Hook must use the same linked-scope locator and symlink checks.
  const files=await readLinkedTreeFiles({projectRoot:root,treeFile:relative,...(executionNodeId?{targetNodeId:executionNodeId}:{})});
  if(!files.length)throw Object.assign(new Error(`执行树 ${relative} 不存在，不能退回其它树`),{code:'ENOENT',path:file});
  if(executionNodeId&&!files.some(entry=>entry.nodes.some(node=>node.id===executionNodeId)))
    throw new Error(`执行树 ${relative} 缺少指定节点 ${executionNodeId}，不能退回主树`);
  return registered||{id:executionNodeId||'execution',title:'本次执行子树',path:relative,role:'reference',editable:true,flowEnabled:false};
}

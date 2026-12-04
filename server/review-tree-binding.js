import path from 'node:path';
import {loadTreeRegistry,findTree,normalizeTreeRegistry} from './tree-registry.js';
import {resolveExecutionTree} from './execution-tree-context.js';
import {gitCommand} from './parallel-worktree.js';
import {parseFlowMarkdown} from './flow-script.js';

// A saved location is not authority to switch trees. A removed folded file may
// move only within its original, host-selected tree, proven by the Git baseline.
export async function resolveReviewTreeFile({candidatePath,sourceCommit,treeId,treeFile,nodeId}) {
  if(!treeId)return treeFile;
  const registry=await loadTreeRegistry({projectRoot:candidatePath,registryFile:path.join(candidatePath,'task-trees.json'),create:false});
  const selected=findTree(registry,treeId);
  // An execution may legitimately re-register the tree set (a folded tree that
  // became its own tree, a migration that rewrites the registry). The identity
  // that matters is the file and the node inside it: prove both and the review
  // can still run. Without that proof the registration gap stays a hard stop,
  // so an unrelated same-named ROOT never gets accepted.
  if(!selected){
    const unregistered=treeFile&&await (async()=>{
      try{await resolveExecutionTree({projectRoot:candidatePath,activeTreeId:'',executionTreeFile:treeFile,executionNodeId:nodeId});return treeFile;}
      catch{return null;}
    })();
    if(!unregistered)throw Object.assign(new Error(`验收候选缺少指定树注册：${treeId}`),{code:'TREE_NOT_FOUND'});
    return unregistered;
  }
  if(treeFile&&treeFile!==selected.path){
    try{
      await resolveExecutionTree({projectRoot:candidatePath,activeTreeId:treeId,executionTreeFile:treeFile,executionNodeId:nodeId});
      return treeFile;
    }catch(error){
      if(error.code!=='ENOENT'||!sourceCommit||!nodeId)throw error;
      if(!await belongedToSelectedTree())throw error;
    }
  }
  await resolveExecutionTree({projectRoot:candidatePath,activeTreeId:treeId,executionTreeFile:selected.path,executionNodeId:nodeId});
  return selected.path;

  async function belongedToSelectedTree(){
    const safe=file=>typeof file==='string'&&!path.isAbsolute(file)&&!file.includes('\\')
      &&file.endsWith('.md')&&file.split('/').every(part=>part&&part!=='.'&&part!=='..');
    if(!safe(treeFile))return false;
    const at=async file=>{
      try{
        const entry=String(await gitCommand(candidatePath,['ls-tree',sourceCommit,'--',file])).split(/\s+/);
        if(!['100644','100755'].includes(entry[0]))return null;
        return String(await gitCommand(candidatePath,['show',`${sourceCommit}:${file}`]));
      }catch(error){if(error.code==='ENOENT')throw error;return null;}
    };
    const raw=await at('task-trees.json');
    let baseline;
    try{baseline=normalizeTreeRegistry(candidatePath,raw?JSON.parse(raw):undefined);}catch{return false;}
    const original=findTree(baseline,treeId);
    if(!original)return false;
    const seen=new Set();
    async function visit(file){
      if(!safe(file)||seen.has(file))return false;
      seen.add(file);
      const markdown=await at(file);
      if(markdown===null)return false;
      const {nodes}=parseFlowMarkdown(markdown);
      if(file===treeFile)return nodes.some(node=>node.id===nodeId);
      for(const node of nodes)if(node.subtreeFile&&await visit(node.subtreeFile))return true;
      return false;
    }
    return visit(original.path);
  }
}

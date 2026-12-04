import {findLinkedTreeNode} from './tree-node-location.js';

// A run points back to its business source; it never inserts its execution
// graph into that source. The execution window owns branch history and status.
export async function recordParallelSourceLocation(projectRoot,run){
 if(!run.sourceTree?.path||!run.branchTree?.path)return;
 const anchorId=run.sourceSelection?.nodeId||run.goal?.stageNodeId||run.jobs?.[0]?.nodeId;
 if(!anchorId)return;
 const location=await findLinkedTreeNode({projectRoot,treeFile:run.sourceTree.path},anchorId);
 if(!location)throw Error(`来源树 ${run.sourceTree.path} 中找不到执行节点 ${anchorId}，不能定位到其它树`);
 const receipt={treeId:run.sourceTree.id,path:location.path,nodeId:anchorId};
 run.branchTree.sourceLink=receipt;
 return receipt;
}

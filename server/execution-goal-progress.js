import {createHash} from 'node:crypto';

const fields=new Set(['CurrentResult','NextIdea','Completion']);
const writers=new Set(['task_tree_write','task_tree_subtree','task_tree_session']);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

const administrativeFile=file=>{
 const normalized=file.replaceAll('\\','/');
 return /(?:^|\/)(?:task-tree\.md|task-trees\.json)$/.test(normalized)
  ||/(?:^|\/)subtrees\/[^/]+\.(?:md|task\.json)$/.test(normalized)
  ||/(?:^|\/)scripts\/steps\//.test(normalized)
  ||/(?:^|\/)\.task-tree[^/]*(?:\/|$)/.test(normalized);
};

// A host-maintained tree is not the worker's only progress channel. The native
// patch tool already reads back changed files: reuse those hashes instead of
// asking the model to write another tree summary. A changed file is an observed
// implementation milestone, never proof that tests or the user goal passed.
function recordArtifactProgress(state,toolName,result){
 if(toolName!=='apply_patch'||result?.implementation!=='codex-standalone-apply-patch'
  ||result.ok!==true||result.running||result.cancelled||result.isError||result.error||result.exitCode!==0
  ||!Array.isArray(result.changes))return null;
 const files=result.changes.filter(change=>change.verified===true&&typeof change.path==='string'&&change.path
  &&!administrativeFile(change.path)&&(['add','update'].includes(change.action)&&/^[a-f0-9]{64}$/i.test(change.sha256||'')
   ||change.action==='delete'))
  .map(({path,action,sha256})=>({path,action,...(action!=='delete'?{sha256}: {})}));
 const changed=files.filter(file=>state.goalProgressValues?.[JSON.stringify(['artifact',file.path])]!==hash(file));
 if(!changed.length)return null;
 for(const file of changed)(state.goalProgressValues||={})[JSON.stringify(['artifact',file.path])]=hash(file);
 return state.goalProgress={kind:'artifact-update',files:changed};
}

// Reuse persisted read-back receipts. Neither requested fields, ordinary
// narration, command stdout, a yielded session nor bookkeeping is a transition.
// Keep hashes for deduplication and only the latest actual transition as text.
export function recordExecutionGoalProgress(state,toolName,result){
 if(toolName==='apply_patch')return recordArtifactProgress(state,toolName,result);
 const file=result?.treePath||result?.file||result?.path;
 if(!writers.has(toolName)||result?.ok!==true||result.running||result.cancelled||result.isError
   ||result.receiptVerification?.readBack!==true||typeof file!=='string'||!Array.isArray(result.changes))return null;
 const changes=result.changes.filter(change=>change.kind==='node-field'&&fields.has(change.field)
   &&typeof change.nodeId==='string'&&typeof change.after==='string'&&change.before!==change.after);
 const changed=changes.filter(change=>state.goalProgressValues?.[JSON.stringify([file,change.nodeId,change.field])]!==hash(change.after));
 if(!changed.length)return null;
 for(const change of changed)(state.goalProgressValues||={})[JSON.stringify([file,change.nodeId,change.field])]=hash(change.after);
 // File patches may arrive between this milestone and its observation. Keep
 // semantic evidence independently instead of letting the latest patch erase it.
 return state.semanticGoalProgress=state.goalProgress={file,changes:changed.map(({nodeId,field,before,after})=>({nodeId,field,before,after}))};
}

import {parseTreeNodeFields} from './tree-quality.js';
import {patchNodeFields} from './tree-node-patch.js';
import '../public/tree-presentation.js';

// The parent is a topic index, but an index still needs a title, question and
// present conclusion. Details continue to live in the same child document.
export function syncSubtreeSummary(parent,subtree,rootId){
 const root=parseTreeNodeFields(subtree).find(node=>node.id===rootId);
 if(!root||!parseTreeNodeFields(parent).some(node=>node.id===rootId))return {ok:false,error:'fold root not found',markdown:parent};
 const fields={};
 for(const field of ['Problem','Completion','CurrentResult'])if(root.fields[field]?.trim())fields[field]=root.fields[field].trim();
 let markdown=patchNodeFields(parent,rootId,fields).markdown;
 if(!globalThis.TaskTreePresentation.generic(root.title)){
  const literalId=rootId.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  markdown=markdown.replace(new RegExp(`^##\\s+${literalId}\\s+-[^\\n]*`,'m'),()=>`## ${rootId} - ${root.title}`);
 }
 return {ok:true,markdown,rootId};
}

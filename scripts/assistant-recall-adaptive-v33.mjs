import {retrieveLocal,restoreSources,terms} from './assistant-recall-local-v31.mjs';

// A local conservative combination: metadata scopes the scene; without
// metadata return every positive lexical candidate, not a tiny universal k.
// Explicit source IDs bypass search; a miss exposes the full archive instead
// of declaring absence. This is not a guarantee of semantic completeness.
export function retrieveAdaptive(index,args={}){
 const start=performance.now();
 if(args.sourceIds?.length)return retrieveLocal(index,args);
 const eligible=index.episodes.filter(e=>(!args.nodeId||!e.nodeId||e.nodeId===args.nodeId)&&(!args.treeId||!e.treeId||e.treeId===args.treeId));
 const scoped=!!args.nodeId&&eligible.length>0&&eligible.every(e=>e.nodeId===args.nodeId);
 const found=retrieveLocal(index,{...args,method:scoped?'scene':'bm25',k:Math.max(1,index.episodes.length)});
 if(found.sourceIds.length)return {...found,policy:scoped?'node-scene':'all-positive-local',retrievalMs:performance.now()-start};
 const full=restoreSources(index,eligible.flatMap(e=>e.sourceIds));
 return {...full,uncertain:true,policy:'full-scope-fallback',retrievalMs:performance.now()-start,modelCalls:0,billableTokens:0};
}

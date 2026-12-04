import {historySnapshot,buildHistoryIndex,queryHistory} from './history-retrieval.js';
import {estimateContextTokens} from './deepseek-context.js';

// Restore source messages in their original roles/order, never as new host
// instructions. Use the same local retrieval as history_search, with no LLM,
// top-k cutoff, source truncation, or additional memory-budget setting.
export function prefetchHistory({originalMessages,messages,query,tools=[],maxInputTokens}) {
  const started=performance.now(),present=new Set(messages),originalSet=new Set(originalMessages);
  const queryText=typeof query==='string'?query:Array.isArray(query)
    ?query.filter(block=>block?.type==='text').map(block=>block.text||'').join('\n'):'';
  const sourceMessages=originalMessages.filter(m=>['user','assistant'].includes(m.role)
    &&typeof m.content==='string'&&m.content.trim());
  const omitted=sourceMessages.filter(m=>m.role==='assistant'&&!m.tool_calls?.length&&!present.has(m));
  const stats={restoredMessages:0,candidateMessages:0,modelCalls:0};
  const finish=(view,status)=>({messages:view,stats:{...stats,status,durationMs:performance.now()-started}});
  if(!omitted.length||!queryText.trim())return finish(messages,'not-needed');
  if(estimateContextTokens(messages,tools)>=maxInputTokens)return finish(messages,'budget');
  const snapshot=historySnapshot(originalMessages,{},messages);
  // Proactive input restores direct episode hits only. Neighbor expansion is
  // still available when the model explicitly requests the history tools.
  const receipt=queryHistory(buildHistoryIndex(snapshot),snapshot,'history_search',{query:queryText},{adjacent:false});
  const missing=new Set(omitted),selected=new Set(receipt.sources.map(s=>sourceMessages[s.order]).filter(m=>missing.has(m)));
  stats.candidateMessages=selected.size;
  if(!selected.size)return finish(messages,'no-match');
  const restored=[...originalMessages.filter(m=>present.has(m)||selected.has(m)),
    ...messages.filter(m=>!originalSet.has(m))];
  stats.beforeEstimateTokens=estimateContextTokens(messages,tools);
  stats.afterEstimateTokens=estimateContextTokens(restored,tools);
  // An oversized automatic restoration is optional. Keep complete sources
  // available to explicit retrieval rather than truncating one to make it fit.
  if(stats.afterEstimateTokens>maxInputTokens)return finish(messages,'budget');
  stats.restoredMessages=selected.size;
  return finish(restored,'restored');
}

import {createHash} from 'node:crypto';
// Projection never rewrites user requirements or the durable dialogue.
export const ACTIVE_HISTORY_POLICY = 'tree-user-history/v3';

// These are source-reference signals, not a semantic acceptance classifier.
// Rejections/amendments also need the source they refer to. Unmatched old
// narration remains available through history_search/history_read.
const referencesReply = /^(?:好(?:的)?|可以|行|没问题|没错|对|是的|ok(?:ay)?|yes|sure)(?=$|[，,。.!！\s])|同意|方案|就这样|就这么|照这个|你(?:刚才)?说|按.{0,12}(?:你|这个|这版|这套|刚才|上面|之前|第二)|用.{0,8}(?:这个|这版|第二|那个)|(?:第一|第二|第三|另一)种|\b(?:agree|agreed|accept|accepted|option|proposal|your plan|as discussed)\b/i;
const textOf = message => typeof message?.content === 'string' ? message.content
  : Array.isArray(message?.content) ? message.content.filter(x=>x?.type==='text').map(x=>x.text||'').join('\n') : '';

export function hostAssignmentMetadata(value) {
  if(value?.origin!=='host-assignment'||typeof value.runId!=='string'||!value.runId
    ||typeof value.taskId!=='string'||!value.taskId||!Number.isSafeInteger(value.generation)||value.generation<1
    ||!(/^[a-f0-9]{64}$/).test(value.contractHash||''))return;
  const {origin,runId,taskId,generation,contractHash}=value;
  return {origin,runId,taskId,generation,contractHash};
}

export function appendHostAssignment(messages,prompt,identity) {
  const source=Array.isArray(messages)?messages:[];
  const content=String(prompt||'');
  const metadata=hostAssignmentMetadata({...identity,origin:'host-assignment',
    contractHash:createHash('sha256').update(content).digest('hex')});
  if(!metadata)return [...source,{role:'user',content}];
  const matching=message=>{const a=hostAssignmentMetadata(message?.hostAssignment);
    return a&&a.runId===metadata.runId&&a.taskId===metadata.taskId&&a.generation===metadata.generation&&a.contractHash===metadata.contractHash;};
  if(matching(source.at(-1)))return [...source];
  const latest=source.findLast(message=>{const a=hostAssignmentMetadata(message?.hostAssignment);
    return a&&a.runId===metadata.runId&&a.taskId===metadata.taskId&&a.generation===metadata.generation;});
  if(matching(latest))return [...source,{role:'user',content:`【宿主续接】继续任务 ${metadata.taskId}（第 ${metadata.generation} 代）；分工合同未变。复用上文合同、已保存成果及最新用户指导，只推进未完成部分。`}];
  return [...source,{role:'user',content,hostAssignment:metadata}];
}

export function projectHostAssignments(messages) {
  const source = Array.isArray(messages) ? messages : [];
  const latestAssignments=new Map();
  for(let i=0;i<source.length;i++){
    const a=source[i]?.role==='user'&&hostAssignmentMetadata(source[i].hostAssignment);
    if(a)latestAssignments.set(JSON.stringify([a.runId,a.taskId,a.generation]),i);
  }
  return source.filter((m,i)=>{
    const a=m.role==='user'&&hostAssignmentMetadata(m.hostAssignment);
    return !a||latestAssignments.get(JSON.stringify([a.runId,a.taskId,a.generation]))===i;
  });
}

export function projectActiveUserHistory(messages) {
  const original=Array.isArray(messages)?messages:[];
  const source=projectHostAssignments(original);
  const lastUser=source.findLastIndex(m=>m.role==='user');
  const keep=new Set();
  let previousReply = -1;
  for (let i=0;i<source.length;i++) {
    const m=source[i];
    if (m.role==='assistant' && !m.tool_calls?.length && textOf(m).trim()) previousReply=i;
    if (m.role==='user' && previousReply>=0 && referencesReply.test(textOf(m))) keep.add(previousReply);
  }
  const recentReply=source.findLastIndex((m,i)=>i<lastUser && m.role==='assistant');
  if(recentReply>=0)keep.add(recentReply);
  const projected=source.filter((m,i)=>{
    return m.role!=='assistant'||m.tool_calls?.length||i>=lastUser||keep.has(i);
  });
  return {messages:projected,stats:{policy:ACTIVE_HISTORY_POLICY,sourceMessages:original.length,
    projectedMessages:projected.length,sourceBytes:Buffer.byteLength(JSON.stringify(original)),
    projectedBytes:Buffer.byteLength(JSON.stringify(projected))}};
}

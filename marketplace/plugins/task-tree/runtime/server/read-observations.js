import {createHash} from 'node:crypto';

const reads=new Set(['read_file','read_document','skills_read']);
const digest=value=>createHash('sha256').update(JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)
  ?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item)).digest('hex');

// This measures information reuse, not business progress. Only explicit reads
// qualify; shell output, polling and test success cannot establish equivalence.
// Keep hashes rather than a second copy of source documents. No judge, timeout,
// refusal or additional request is needed to deliver the feedback.
export function createReadObservations(){
 const seen=new Map(),pending=new Map();
 return {
  record({name,args,result,round,callId,ok,invoked}){
   if(!invoked)return;
   if(!reads.has(name))return;
   const key=digest([name,args]);
   if(!ok){seen.delete(key);pending.delete(key);return;}
   const {hookContext,hookBlocked,...evidence}=result||{};
   const observationSha256=digest(evidence),prior=seen.get(key);
   const unchanged=prior?.observationSha256===observationSha256;
   const current={round,callId,observationSha256,advised:unchanged&&prior.advised===true};
   seen.set(key,current);
   if(!unchanged)pending.delete(key);
   if(prior?.round<round&&unchanged){
    const repeated={round,toolName:name,argumentSha256:key,observationSha256,
     previousRound:prior.round,...(prior.callId?{previousToolCallId:prior.callId}:{}),...(callId?{toolCallId:callId}:{})};
    const feedbackQueued=!current.advised;
    if(feedbackQueued)pending.set(key,repeated);
    return {...repeated,feedbackQueued};
   }
  },
  feedback(){
   if(!pending.size)return;
   const observations=[...pending];pending.clear();
   for(const [key]of observations)seen.get(key).advised=true;
   // One advisory per unchanged-content episode. A new result/failure retires
   // obsolete pending advice; further repeats still produce diagnostic events.
   // Keep only host-generated call references here, never path/argument text.
   const receipts=observations.map(([,entry])=>`${entry.toolName}：第${entry.previousRound}轮${entry.previousToolCallId?`回执${JSON.stringify(entry.previousToolCallId)}`:''} → 第${entry.round}轮${entry.toolCallId?`回执${JSON.stringify(entry.toolCallId)}`:''}`).join('；');
   return {role:'system',content:`【重复观察回执】${receipts}，以相同参数返回相同内容。优先复用这些已有回执，直接完成原任务当前尚缺的实现、验证或调查；需要其他证据就换具体来源或读取范围。这不代表整个任务没有进展；核对修改或环境变化时可继续读取，全部工具保持可用。同一内容不重复提醒。`};
  }
 };
}

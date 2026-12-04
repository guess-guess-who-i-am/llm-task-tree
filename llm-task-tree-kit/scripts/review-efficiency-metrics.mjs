import {parseCompletionReview} from '../server/node-completion-review.js';

export const median = values => {
 const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b),n=sorted.length;
 return n?(sorted[Math.floor((n-1)/2)]+sorted[Math.floor(n/2)])/2:null;
};
export function classifyFailure(record){
 if(record.status==='completed')return null;
 const error=String(record.error||'');
 if(/上下文容量|context.*(?:capacity|window|length)/i.test(error))return 'local-context-capacity';
 if(/HTTP [45]\d\d|HEADERS_TIMEOUT|STREAM.*TIMEOUT|网络|连接|请求超时/i.test(error))return 'transport-or-upstream';
 return record.finishedAt?'other-execution':'pending';
}
export function providerTokens(record){
 const rounds=record.timing?.rounds;
 return rounds?.length&&rounds.every(r=>Number.isFinite(r.tokenUsage?.totalTokens))
  ?rounds.reduce((total,r)=>total+r.tokenUsage.totalTokens,0):null;
}
export function finalVerdict(record){
 try{return parseCompletionReview(record.finalOutput||record.output).verdict;}catch{return undefined;}
}
export function summarizeRepeat(record){
 const rows=record.cases.map(c=>{
  const expected=c.items?.[0]?.expected||c.expected;
  const decision=finalVerdict(c);
  return{id:c.id,method:c.method,fixtureId:c.fixtureId,status:c.status,expected,decision,
   correct:c.status==='completed'&&c.unchanged===true&&decision===expected,
   failure:classifyFailure(c),wallMs:c.wallMs,tokens:providerTokens(c),rounds:c.timing?.rounds?.length,
   requestMs:(c.timing?.rounds||[]).reduce((s,r)=>s+(r.requestMs||0),0),
   streamMs:(c.timing?.rounds||[]).reduce((s,r)=>s+(r.streamMs||0),0),
   hookMs:(c.timing?.hooks||[]).reduce((s,r)=>s+r.durationMs,0),
   toolMs:(c.timing?.tools||[]).reduce((s,r)=>s+r.durationMs,0)};
 });
 const summary=['full-agent','packet'].map(method=>{
  const samples=rows.filter(c=>c.method===method);
  return{method,ended:samples.length,correct:samples.filter(c=>c.correct).length,
   falseAccept:samples.filter(c=>c.expected==='failed'&&c.decision==='pass').length,
   falseReject:samples.filter(c=>c.expected==='pass'&&c.decision==='failed').length,
   incomplete:samples.filter(c=>c.status!=='completed').length,
   invalidFinalFormat:samples.filter(c=>c.status==='completed'&&!c.decision).length,
   totalKnownTokens:samples.reduce((s,c)=>s+(c.tokens||0),0),tokensKnown:samples.every(c=>c.tokens!==null)};
 });
 const pairs=rows.filter(c=>c.method==='packet').map(candidate=>({candidate,baseline:rows.find(c=>c.method==='full-agent'&&c.fixtureId===candidate.fixtureId)}));
 const valid=pairs.filter(p=>p.candidate.correct&&p.baseline?.correct);
 return{ended:rows.length,summary,rows,pairs,
  pairedCorrect:valid.length,medianWallRatio:median(valid.map(p=>p.candidate.wallMs/p.baseline.wallMs)),
  medianTokenRatio:median(valid.filter(p=>p.baseline.tokens>0&&p.candidate.tokens!==null).map(p=>p.candidate.tokens/p.baseline.tokens)),
  limitation:'All failures remain in summary; successful-pair ratios alone cannot establish equivalent reliability. Same arrival wave, shared upstream load, fixed candidates.'};
}

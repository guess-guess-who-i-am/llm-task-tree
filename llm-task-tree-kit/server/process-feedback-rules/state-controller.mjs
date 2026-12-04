import { performance } from 'node:perf_hooks';
import { publicCompletionEvidence } from './evidence-planner.mjs';

// Observable evidence rules, not a trained PRM or an estimate of causal reward.
const tools = new Set(['list','read','search','write','patch','test','finish']);
const mutation = a => ['write','patch'].includes(a?.tool);
const stable = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
const actionOf = c => c?.action ?? c ?? {};
const goalKey = g => typeof g === 'string' ? g : stable(g);
const scope = (c, g) => c?.taskId ?? (typeof g === 'object' ? g?.id : null) ?? 'task';
const sameScope = (e,c,g) => (e.taskId ?? 'task') === scope(c,g) && (!e.goal || goalKey(e.goal) === goalKey(g));
const cost = wallMs => ({inputTokens:0,outputTokens:0,totalTokens:0,wallMs});
const isComplete = e => e?.complete === true && !e?.truncated;
const resultKey = o => stable({ok:o.ok,result:o.result,error:o.error});

export function publicAction(candidate) {
  const a=actionOf(candidate),out={};
  // Deliberately do not copy labels, scores, references, or acceptance results.
  for(const key of ['tool','path','offset','column','limit','query','content','oldText','newText']) if(a[key]!==undefined) out[key]=a[key];
  return out;
}

function validAction(a) {
  if(!tools.has(a.tool)) return false;
  if(a.tool==='finish') return true;
  if(a.tool==='search') return typeof a.query==='string' && a.query.length>0;
  if(typeof a.path!=='string'||!a.path||a.path.startsWith('/')||a.path.split(/[\\/]/).includes('..')) return false;
  if(a.tool==='write') return typeof a.content==='string';
  if(a.tool==='patch') return typeof a.oldText==='string' && a.oldText.length>0 && typeof a.newText==='string';
  if(a.tool==='read') return ['offset','limit','column'].every(k=>a[k]===undefined || Number.isSafeInteger(a[k]) && a[k]>=(k==='column'?0:1));
  return true;
}

function currentVersion(prefix) { return prefix.at(-1)?.stateAfter ?? 'initial'; }
function latestMutation(prefix) { return prefix.findLastIndex(e=>(e.changes?.length??0)>0); }
function verified(prefix,goal,candidate) {
  const last=latestMutation(prefix);
  const relevant=e=>sameScope(e,candidate,goal);
  const records=prefix.filter(relevant);
  const lastChange=prefix.slice(0,last+1).filter(relevant).length-1;
  return publicCompletionEvidence({goal,records,lastChange,currentState:currentVersion(prefix)}).verified;
}

// Compare the requested region with bodies actually retained in this request,
// not just the requested path/limit or an earlier raw, unprojected observation.
export function retainedReadCoverage({goal,prefix=[],candidate}={}) {
  const a=publicAction(candidate),version=currentVersion(prefix);
  if(a.tool!=='read') return null;
  const position=(a,b)=>a[0]-b[0]||a[1]-b[1];
  const spans=[];
  for(const e of prefix) {
    if(!sameScope(e,candidate,goal)||e.stateBefore!==version||e.stateAfter!==version
      ||(!e.visible&&e.visibleResult===undefined)||!e.ok||!isComplete(e)||e.action?.tool!=='read'||e.action.path!==a.path) continue;
    const r=e.visibleResult??e.result;
    if(r?.omitted) continue;
    const text=typeof r==='string'?r:r?.text;
    if(typeof text!=='string') continue;
    const total=typeof r==='string'?text.split('\n').length:r.totalLines;
    if(!Number.isSafeInteger(total)||total<1) continue;
    const offset=r?.offset??e.action.offset??1,column=r?.column??e.action.column??0;
    const lines=text.split('\n');
    // A non-clipped executor window includes its final line in full. A small
    // window can still be incomplete as a file while fully proving its region.
    const end=r?.truncated||r?.nextRead!=null
      ? [offset+lines.length-1,(lines.length===1?column:0)+lines.at(-1).length]
      : [Math.min(offset+lines.length,total+1),0];
    spans.push({start:[offset,column],end,total,index:e.index});
  }
  spans.sort((x,y)=>position(x.start,y.start));
  if(!spans.length) return null;
  const total=spans[0].total,start=[a.offset??1,a.column??0];
  if(start[0]>total) return null;
  const end=[Math.min(start[0]+(a.limit??(a.offset===undefined?total:200)),total+1),0];
  let cursor=start;const steps=[];
  for(const span of spans) {
    if(span.total!==total||position(span.start,cursor)>0||position(span.end,cursor)<=0) continue;
    cursor=span.end;steps.push(span.index);
    if(position(cursor,end)>=0) return {steps,path:a.path,state:version,reason:'requested-region-already-visible'};
  }
  return null;
}
function repeatEvidence(goal,prefix,candidate,observation) {
  const reason=candidate?.recoveryReason;
  if(typeof reason==='string' && reason.trim() && !prefix.some(e=>sameScope(e,candidate,goal)
    && e.stateBefore===currentVersion(prefix)&&e.stateAfter===currentVersion(prefix)
    && e.recoveryReason===reason&&stable(publicAction(e.action))===stable(publicAction(candidate))
    && isComplete(e))) return null;
  if(!observation) {
    const coverage=retainedReadCoverage({goal,prefix,candidate});
    if(coverage) return `steps:${coverage.steps.join(',')}:retained-read-region-covered`;
  }
  const a=publicAction(candidate),version=observation?.stateBefore ?? currentVersion(prefix);
  for(let i=prefix.length-1;i>=0;i--) {
    const e=prefix[i];
    if(!sameScope(e,candidate,goal)||e.stateAfter!==version||!isComplete(e)) continue;
    if(stable(publicAction(e.action))!==stable(a)) continue;
    // Restoration, changed evidence, changed goal, missing retained body, or a
    // partial result permits recovery instead of labeling exploration useless.
    if(e.stateBefore!==version || prefix.slice(i+1).some(x=>sameScope(x,candidate,goal) && (x.informationAdded===true || x.stateBefore!==x.stateAfter))) continue;
    if(observation) {
      if(isComplete(observation) && observation.stateAfter===version && resultKey(e)===resultKey(observation)) return `step:${e.index}:same-complete-result-and-state`;
    } else if(e.visible===true && ['read','list','search','test'].includes(a.tool)) return `step:${e.index}:retained-complete-evidence`;
  }
  return null;
}

export async function evaluateStep({goal,prefix=[],candidate,observation,budget={}}={}) {
  const start=performance.now(),a=publicAction(candidate),evidence=[];
  let label='unknown',confidence=null,correctness=null;
  const repeated=repeatEvidence(goal,prefix,candidate,observation);
  if(!validAction(a)) { label='negative';confidence=1;evidence.push('invalid-or-unsupported-action'); }
  else if(repeated) {label='negative';confidence=1;evidence.push(repeated,'redundant-visible-operation; not causal task reward');}
  else if(observation) {
    if(observation.infrastructureUnknown) evidence.push('observation-or-infrastructure-unknown');
    else if((observation.changes?.length??0)>0) {label='unknown';evidence.push('observable-state-change; task benefit requires verification');}
    else if(['read','search','list','test'].includes(a.tool) && observation.result!==undefined) {
      label='neutral';confidence=1;evidence.push(observation.ok===false?'diagnostic-exploration-or-recovery':'exploration-preserved');
      if(a.tool==='test' && observation.result?.code===0 && !observation.result?.timedOut && !observation.result?.signal) {
        label='positive';correctness=1;evidence.push('visible-test-passed; only this test at this state');
      }
      if(!isComplete(observation)) evidence.push('partial-evidence; continuation-permitted');
    } else if(observation.ok===false) {label='neutral';confidence=1;evidence.push('new-action-failure-is-recovery-information');}
    else if(a.tool==='finish') evidence.push('finish-request-is-not-external-acceptance');
  } else {
    evidence.push('candidate-unexecuted; correctness-progress-promise-unidentified');
    if(a.tool==='finish' && !verified(prefix,goal,candidate)) evidence.push('verification-gap');
  }
  if(Number.isFinite(budget.remainingTokens)&&budget.remainingTokens<=0) evidence.push('token-budget-exhausted');
  return {label,confidence,evidence,scores:{correctness,progress:null,promise:null},cost:cost(performance.now()-start),method:'observable-state-evidence/v1'};
}

export async function selectAction({goal,prefix=[],candidates=[],budget={}}={}) {
  const start=performance.now(),evaluated=[];
  if(!Array.isArray(candidates)) throw TypeError('candidates must be an array');
  const ids=candidates.map((c,i)=>String(c.id??c.candidateId??i));
  if(new Set(ids).size!==ids.length) throw Error('candidate ids must be unique');
  for(const [i,c] of candidates.entries()) {
    const action=publicAction(c),feedback=await evaluateStep({goal,prefix,candidate:{action,taskId:c.taskId,recoveryReason:c.recoveryReason},budget});
    const estimate=c.estimatedCost;
    const over=Number.isFinite(estimate?.totalTokens)&&Number.isFinite(budget.remainingTokens)&&estimate.totalTokens>budget.remainingTokens
      || Number.isFinite(estimate?.wallMs)&&Number.isFinite(budget.remainingWallMs)&&estimate.wallMs>budget.remainingWallMs;
    const budgetClosed=Number.isFinite(budget.remainingActions)&&budget.remainingActions<=0 || Number.isFinite(budget.remainingTokens)&&budget.remainingTokens<=0;
    const rejected=feedback.label==='negative'||over||budgetClosed||action.tool==='finish'&&!verified(prefix,goal,c);
    const dirty=latestMutation(prefix)>prefix.findLastIndex(e=>e.action?.tool==='test'&&e.ok);
    const sourceKnown=prefix.some(e=>sameScope(e,c,goal) && e.stateAfter===currentVersion(prefix) && e.visible && e.ok && ['read','search'].includes(e.action?.tool) && (e.action.path===action.path || e.action.tool==='search'&&e.result?.some?.(h=>h.path===action.path)));
    // Lexicographic evidence obligations; these are explicit engineering policy,
    // not numeric predictions attributed to WebArbiter or Xi AgentPRM.
    const priority=action.tool==='test'&&dirty?3:mutation(action)&&sourceKnown?2:action.tool==='finish'?2:1;
    evaluated.push({candidateId:ids[i],feedback,admitted:!rejected,priority,estimatedCost:estimate??null,reason:over?'estimated-cost-exceeds-budget':budgetClosed?'budget-exhausted':rejected?'observable-obligation-or-invalid-repeat':'admitted'});
  }
  const admitted=evaluated.filter(e=>e.admitted);
  admitted.sort((a,b)=>b.priority-a.priority || (a.estimatedCost?.totalTokens!=null&&b.estimatedCost?.totalTokens!=null?a.estimatedCost.totalTokens-b.estimatedCost.totalTokens:0));
  const selected=admitted[0];
  return {candidateId:selected?.candidateId??null,feedback:selected?.feedback??{label:'unknown',confidence:null,evidence:['no-admissible-candidate; request-new-evidence-or-stop'],scores:{correctness:null,progress:null,promise:null},cost:cost(0),method:'observable-state-evidence/v1'},cost:cost(performance.now()-start),comparisons:evaluated,stepSize:{atomicActions:1,reason:'observe-after-each-action; no validated multi-action value or recovery guarantee'}};
}

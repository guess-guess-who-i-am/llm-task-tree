// Offline evidence accounting. Selection sees initial task profiles and past
// training rows only; outcomes of a held-out run are used exclusively to score.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {collectParallelTurnTimings,accountParallelTokens} from './parallel-token-accounting.mjs';

const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const unique=xs=>[...new Set(xs)];
export function distribution(xs){
  const values=xs.filter(Number.isFinite).sort((a,b)=>a-b),n=values.length;
  return {n,mean:n?values.reduce((a,b)=>a+b,0)/n:null,median:n?(values[Math.floor((n-1)/2)]+values[Math.floor(n/2)])/2:null,
    min:n?values[0]:null,max:n?values[n-1]:null};
}
export function qualifies(row){return row.status==='completed'&&row.qualityPassed===true&&row.originalEligible===true
  &&row.modelMatched===true&&Number.isInteger(row.workers)&&row.workers===row.requestedWorkers&&row.runtimeVerified===true;}

export function phaseAccounting(c){
  const run=c.run||{},parallel=c.parallelRun,summaryIds=new Set((parallel?.jobs||[]).filter(j=>j.deliveryRole==='source-tree-summary').map(j=>j.taskId));
  let intervals=(parallel?.events||[]).filter(e=>e.type==='worker_turn_timing').map(e=>e.detail||e)
    .filter(e=>!summaryIds.has(e.taskId)).map(e=>({taskId:e.taskId,start:Date.parse(e.timing?.startedAt),duration:e.timing?.totalMs}));
  if(!parallel?.jobs?.length&&run.timing)intervals=[{taskId:'single-business',start:Date.parse(run.timing.startedAt),duration:run.timing.totalMs}];
  intervals=intervals.filter(i=>Number.isFinite(i.start)&&Number.isFinite(i.duration)&&i.duration>=0).map(i=>({...i,end:i.start+i.duration}));
  const span=intervals.length?Math.max(...intervals.map(i=>i.end))-Math.min(...intervals.map(i=>i.start)):null;
  const wallSeconds=Number.isFinite(c.wallMs)?c.wallMs/1000:null;
  // The business envelope includes startup/hooks and branch node delivery. The
  // residual includes parent planning, all off-envelope reviews/merge and repair.
  // Concurrent review inside the envelope is NOT added to the residual again.
  const details=collectParallelTurnTimings(run,parallel).map(({role,timing:t})=>({role,totalSeconds:t.totalMs/1000,
    rounds:t.rounds?.length||0,reportedTokens:[...(t.rounds||[]),...(t.summaryRequests||[])].reduce((s,r)=>s+(r.tokenUsage?.totalTokens||0),0),
    startupHookSeconds:(t.hooks||[]).filter(h=>['SessionStart','UserPromptSubmit'].includes(h.event)).reduce((s,h)=>s+(h.durationMs||0),0)/1000}));
  return {businessSpanSeconds:span===null?null:span/1000,
    offBusinessEnvelopeSeconds:span!==null&&wallSeconds!==null?wallSeconds-span/1000:null,
    cumulativeBusinessSeconds:intervals.reduce((s,i)=>s+i.duration,0)/1000,intervals:intervals.map(i=>({taskId:i.taskId,startedAt:new Date(i.start).toISOString(),finishedAt:new Date(i.end).toISOString(),seconds:i.duration/1000})),
    envelopeValid:span!==null&&wallSeconds!==null&&span/1000<=wallSeconds,details};
}
export function breakEven(single,multi){
  if(!qualifies(single)||!qualifies(multi)||single.stratumId!==multi.stratumId||single.taskGroup!==multi.taskGroup||single.workers!==1||multi.workers<=1)return null;
  const a=single.phases,b=multi.phases;
  if(!a?.envelopeValid||!b?.envelopeValid)return null;
  const saved=a.businessSpanSeconds-b.businessSpanSeconds,added=b.offBusinessEnvelopeSeconds-a.offBusinessEnvelopeSeconds;
  return {baselineId:single.id,candidateId:multi.id,workers:multi.workers,businessSavedSeconds:saved,
    additionalOffEnvelopeSeconds:added,netSavedSeconds:single.seconds-multi.seconds,
    identityResidualSeconds:(single.seconds-multi.seconds)-(saved-added),
    tokenRatio:single.tokensComplete&&multi.tokensComplete?multi.reportedTokens/single.reportedTokens:null,
    interpretation:'Observed accounting identity, not a causal estimate or a future threshold.'};
}

export function empiricalProfiles(rows){
  const groups=new Map();
  for(const r of rows){const key=JSON.stringify([r.stratumId,r.taskGroup,r.workers,r.planVariant??'historical-fixed']);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(r);}
  return [...groups.values()].map(rs=>{const good=rs.filter(qualifies),complete=good.filter(r=>r.tokensComplete);return {
    stratumId:rs[0].stratumId,configuration:rs[0].configuration,taskGroup:rs[0].taskGroup,workers:rs[0].workers,planVariant:rs[0].planVariant??'historical-fixed',
    attempts:rs.length,qualified:good.length,qualifiedIds:good.map(r=>r.id),allAttemptIds:rs.map(r=>r.id),
    observedQualifiedFraction:good.length/rs.length,seconds:distribution(good.map(r=>r.seconds)),
    tokens:distribution(complete.map(r=>r.reportedTokens)),missingQualifiedUsage:good.length-complete.length,
    evidenceTier:rs.every(r=>r.runtimeVerified)?'verified-runtime':'unverified-runtime',
    limitation:'Observed outcomes and min/max, not population success probability or predictive confidence bounds.'};});
}
export function lookupHistory(rows,{stratumId,taskGroup,objective,planVariant='historical-fixed'}){
  if(!['seconds','tokens'].includes(objective))throw Error('Specify seconds or tokens; no invented composite weights');
  const matched=rows.filter(r=>r.stratumId===stratumId&&r.taskGroup===taskGroup&&(r.planVariant??'historical-fixed')===planVariant);
  const profiles=empiricalProfiles(matched),usable=profiles.filter(p=>p.qualified===p.attempts&&p.qualified>0&&p.seconds.n===p.qualified&&(objective!=='tokens'||p.missingQualifiedUsage===0));
  if(!usable.some(p=>p.workers===1)||!usable.some(p=>p.workers>1))return {status:'insufficient-evidence',selectedWorkers:null,profiles,reason:'No complete single-versus-multiple comparison for this exact configuration and task profile.'};
  const ordered=[...usable].sort((a,b)=>a[objective].mean-b[objective].mean||a.workers-b.workers);
  const frontier=usable.filter(a=>!usable.some(b=>b!==a&&b.seconds.mean<=a.seconds.mean&&b.tokens.n===b.qualified&&a.tokens.n===a.qualified&&b.tokens.mean<=a.tokens.mean&&(b.seconds.mean<a.seconds.mean||b.tokens.mean<a.tokens.mean)));
  return {status:'historical-candidate',selectedWorkers:ordered[0].workers,objective,profiles,frontierWorkers:frontier.map(p=>p.workers),
    stableObservedSeparation:ordered.slice(1).every(p=>ordered[0][objective].max<p[objective].min),
    reason:'Exact prior profile only; no unseen-task accuracy or optimum guarantee.'};
}

export function empiricalMappings(rows){
  const keys=new Map();
  for(const r of rows){
    const planVariant=r.planVariant??'historical-fixed',key=JSON.stringify([r.stratumId,r.taskGroup,planVariant]);
    if(!keys.has(key))keys.set(key,{stratumId:r.stratumId,taskGroup:r.taskGroup,planVariant});
  }
  return [...keys.values()].flatMap(key=>['seconds','tokens'].map(objective=>({
    ...key,objective,...lookupHistory(rows,{...key,objective})
  })));
}

export function replayRepeat(rows){
  const families=unique(rows.map(r=>r.taskGroup)).sort(),policies=[];
  for(const objective of ['seconds','tokens']){
    const selections=[];
    for(const taskGroup of families){
      const train=rows.filter(r=>r.taskGroup===taskGroup&&r.repeat===0&&qualifies(r)&&(objective!=='tokens'||r.tokensComplete));
      const chosen=[...train].sort((a,b)=>(objective==='seconds'?a.seconds-b.seconds:a.reportedTokens-b.reportedTokens)||a.workers-b.workers)[0];
      if(!chosen){selections.push({taskGroup,abstained:true});continue;}
      const test=rows.find(r=>r.taskGroup===taskGroup&&r.repeat===1&&r.stratumId===chosen.stratumId&&r.workers===chosen.workers);
      if(!test){selections.push({taskGroup,abstained:true});continue;}
      const testQualified=qualifies(test),oracle=rows.filter(r=>r.taskGroup===taskGroup&&r.repeat===1&&qualifies(r)&&(objective!=='tokens'||r.tokensComplete))
        .sort((a,b)=>(objective==='seconds'?a.seconds-b.seconds:a.reportedTokens-b.reportedTokens)||a.workers-b.workers)[0];
      const predicted=objective==='seconds'?chosen.seconds:chosen.reportedTokens;
      const observed=objective==='seconds'?test.seconds:(test.tokensComplete?test.reportedTokens:null);
      selections.push({taskGroup,workers:chosen.workers,trainId:chosen.id,testId:test.id,qualified:testQualified,
        prediction:predicted,observation:observed,absoluteError:observed===null?null:Math.abs(observed-predicted),
        absoluteRelativeError:observed===null||!testQualified?null:Math.abs(observed-predicted)/observed,
        regret:testQualified&&observed!==null&&oracle?observed-(objective==='seconds'?oracle.seconds:oracle.reportedTokens):null,
        fastestQualifiedTestWorkers:oracle?.workers??null,
        exactMatch:testQualified&&Boolean(oracle)&&test.workers===oracle.workers, failureReason:testQualified?'':test.failureReason});
    }
    policies.push({objective,selections,selected:selections.filter(s=>!s.abstained).length,qualified:selections.filter(s=>s.qualified).length,
      exactMatches:selections.filter(s=>s.exactMatch).length,successfulPredictionRelativeError:distribution(selections.map(s=>s.absoluteRelativeError)),
      successfulRegret:distribution(selections.map(s=>s.regret))});
  }
  return {trainRepeat:0,testRepeat:1,policies,limitation:'Repeat stability on recurring templates, not an unseen-task test. Failed delivery remains a failure; no speedup computed for it.'};
}

export function predictionAudit(rows){
  const predictions=[];
  for(const train of rows.filter(r=>r.repeat===0&&qualifies(r))){
    const test=rows.find(r=>r.repeat===1&&r.stratumId===train.stratumId&&r.taskGroup===train.taskGroup&&r.workers===train.workers);
    if(!test)continue;
    predictions.push({trainId:train.id,testId:test.id,taskGroup:train.taskGroup,workers:train.workers,qualified:qualifies(test),
      secondsPrediction:train.seconds,secondsObservation:test.seconds,
      successfulSecondsRelativeError:qualifies(test)?Math.abs(test.seconds-train.seconds)/test.seconds:null,
      tokenPrediction:train.tokensComplete?train.reportedTokens:null,tokenObservation:test.tokensComplete?test.reportedTokens:null,
      successfulTokenRelativeError:qualifies(test)&&train.tokensComplete&&test.tokensComplete?Math.abs(test.reportedTokens-train.reportedTokens)/test.reportedTokens:null});
  }
  return {predictions,attempts:predictions.length,qualified:predictions.filter(p=>p.qualified).length,
    successfulSecondsRelativeError:distribution(predictions.map(p=>p.successfulSecondsRelativeError)),
    successfulTokenRelativeError:distribution(predictions.map(p=>p.successfulTokenRelativeError)),
    limitation:'Train repeat zero; test repeat one. Not independent task generalization; failures remain in qualified denominator.'};
}

const familyGroups={small:'eight-string-modules',medium:'eight-algorithm-modules',complex:'eight-advanced-modules'};
async function json(repo,file){return JSON.parse(await readFile(path.join(repo,file),'utf8'));}
function configKey(configuration){return digest(configuration).slice(0,20);}

export async function quantify(repo=path.resolve(import.meta.dirname,'..')){
  const corpus=await json(repo,'test-runs/historical-task-grading-20261102/corpus.json');
  const real=await json(repo,'test-runs/historical-task-grading-20261102/real-corpus.json');
  const rows=corpus.rows.map(r=>{const o=r.outcome,c=r.configuration;const configuration={model:c.model,revision:c.revision,contextWindowTokens:c.contextWindowTokens,harness:c.harness,coLoad:c.coLoad};
    const repeat=Number(r.caseId?.match(/-r(\d+)$/)?.[1]);return {id:r.runId,caseId:r.caseId,source:r.file,taskGroup:r.taskGroup,repeat:Number.isInteger(repeat)?repeat:null,
      configuration,stratumId:configKey(configuration),workers:o.actualWorkers,requestedWorkers:r.requestedWorkers,status:o.status,
      qualityPassed:o.qualityPassed,originalEligible:o.eligibleAsOriginallyRecorded,modelMatched:o.modelMatched,runtimeVerified:c.sourceUnchanged===true&&Boolean(c.revision)&&Boolean(c.model),
      seconds:Number.isFinite(o.wallMs)?o.wallMs/1000:null,reportedTokens:o.tokens?.totalTokens??null,tokensComplete:o.tokens?.complete===true,failureReason:o.error||'original delivery/model/count gate not met',
      usageBasis:'Historical recorded completeness; not independently audited provider billing.',profileSource:'preflight-replays.json; taskGroup is a template identity, not a learned semantic distance'};});
  const sources=['docs/capability-granularity-20261013.json','docs/headcount-mapping-20261103/gpt-complex-pilot.json','docs/headcount-retest-20261103/gpt-complex-pilot.json','docs/headcount-retest-20261103/glm-complex-pilot.json','docs/partition-pilot-20261103/control.json','docs/partition-pilot-20261103/candidate.json'];
  const rawRows=[],manifest=[];
  const repair=await json(repo,'docs/headcount-mapping-20261103/gpt-repair-timing-recovery.json');
  for(const source of sources){
    const d=await json(repo,source),legacy=source===sources[0];
    for(const c of d.cases){
      const r=c.run||{};if(!r.id)continue;
      if(source===sources[1]&&repair.bindingVerified)for(const x of c.parallelRun?.reviewRepairs||[])if(x.taskId===repair.taskId&&!x.timing)x.timing=repair.timing;
      const configuration=legacy?rows.find(x=>x.id===r.id)?.configuration:{model:d.design.model,revision:d.design.runtimeRevision,contextWindowTokens:d.design.contextWindowTokens,
        harness:d.design.entry,coLoad:source.includes('/partition-pilot-')?'two concurrent experiment services plus unknown external gateway load':d.design.concurrency,reasoningEffort:r.timing?.reasoningEffort};
      if(!configuration)throw Error('Raw run absent from corpus: '+r.id);
      const counts=c.workerCounts||{businessWorkers:c.actualWorkers};
      const token=accountParallelTokens(r,c.parallelRun);
      const row={id:r.id,caseId:c.id,source,taskGroup:familyGroups[c.family],repeat:c.repeat,configuration,stratumId:configKey(configuration),
        workers:counts.businessWorkers,requestedWorkers:c.width,status:r.status,qualityPassed:c.quality?.ok,originalEligible:c.eligible,
        modelMatched:c.modelMatched??c.modelVerification?.matched,runtimeVerified:d.sourceUnchanged===true&&Boolean(configuration.revision),
        seconds:c.wallMs/1000,reportedTokens:token.totalTokens,tokensComplete:token.complete,tokenAccounting:token,
        failureReason:r.error||c.error||'original delivery/model/count gate not met',phases:phaseAccounting(c),
        profileSource:legacy?'test-runs/historical-task-grading-20261102/preflight-replays.json':'docs/headcount-retest-20261103/predecision-profile.json',
        planVariant:source.includes('/partition-pilot-')?source.split('/').at(-1).replace('.json',''):'historical-fixed'};
      rawRows.push(row);const i=rows.findIndex(x=>x.id===row.id);if(i<0)rows.push(row);else rows[i]=row;
    }
    manifest.push({source,cases:d.cases.length,sourceUnchanged:d.sourceUnchanged});
  }
  if(unique(rows.map(r=>r.id)).length!==rows.length)throw Error('Duplicate execution identities');
  const profiles=empiricalProfiles(rows),pairs=[];
  for(const candidate of rawRows.filter(r=>r.workers>1)){
    const single=rawRows.find(r=>r.stratumId===candidate.stratumId&&r.taskGroup===candidate.taskGroup&&r.repeat===candidate.repeat&&r.workers===1);
    const pair=single&&breakEven(single,candidate);if(pair)pairs.push(pair);
  }
  const controlled=rawRows.filter(r=>r.source===sources[0]);
  const repeat=replayRepeat(controlled),prediction=predictionAudit(controlled);
  const initial=await json(repo,'test-runs/historical-task-grading-20261102/analysis.json');
  const initialProfiles=initial.benchmarkGrading.groups.map(g=>({taskGroup:g.group,grade:g.level,parallelUnits:g.parallelUnits,coupling:g.coupling,source:'blind initial analysis replay; no execution outcomes'}));
  const gradeOnly=await json(repo,'docs/headcount-retest-20261103/grade-only-heldout.json');
  const gradeErrors=gradeOnly.filter(x=>Number.isFinite(x.secondsOverHindsight));
  const exactProfileHeldout=unique(controlled.map(r=>r.taskGroup)).map(taskGroup=>({taskGroup,matchedTrainingFamilies:0,abstain:true,
    reason:'Other task families have different mechanisms; no validated similarity model exists. Exact template matching must not use this held-out family.'}));
  const decision=await json(repo,'docs/partition-pilot-20261103/predecision.json'),pilot=await json(repo,'docs/partition-pilot-20261103/analysis.json');
  const estimateErrors=pilot.arms.flatMap(arm=>arm.expected.map((ids,i)=>{
    const low=ids.reduce((s,id)=>s+decision.analysis.items.find(x=>x.id===id).seconds.low,0);
    const high=ids.reduce((s,id)=>s+decision.analysis.items.find(x=>x.id===id).seconds.high,0);
    const observed=arm.phases.find(p=>p.taskId==='branch'+i).seconds;
    return {arm:arm.arm,ids,low,high,observedSeconds:observed,insideEstimatedRange:low<=observed&&observed<=high,
      observedDividedByMidpoint:observed/((low+high)/2),limitation:'Grouped execution includes shared reasoning and Hook; not a per-module estimator calibration.'};}));
  const lookups=[];
  for(const taskGroup of unique(controlled.map(r=>r.taskGroup)))for(const objective of ['seconds','tokens']){
    const stratumId=controlled[0].stratumId;lookups.push({stratumId,taskGroup,objective,...lookupHistory(controlled,{stratumId,taskGroup,objective})});}
  const mappings=empiricalMappings(rows);
  const output={schema:'agent-allocation-quantification/v1',createdAt:new Date().toISOString(),noModelCalls:true,productionPolicyChanged:false,
    inventory:{oldExecutions:corpus.rows.length,oldTaskFamilies:corpus.stats.taskGroups,oldStrata:unique(corpus.rows.map(r=>JSON.stringify(r.configuration))).length,
      realExecutions:real.rows.length,realTopLevel:real.stats.topLevelExecutions,realContextualTasks:real.stats.topLevelContextualTaskGroups,
      realJobs:real.stats.nestedJobs,uniqueExecutionsAfterSupplement:rows.length,rawPhaseExecutions:rawRows.length,
      qualifiedExecutions:rows.filter(qualifies).length,qualifiedCompleteUsage:rows.filter(r=>qualifies(r)&&r.tokensComplete).length},
    manifest,rows,profiles,pairs,lookups,mappings,repeatStability:repeat,predictionAudit:prediction,initialProfiles,
    taskFamilyHoldout:{gradeOnly:{evaluated:gradeErrors.length,exactFastestMatches:gradeErrors.filter(x=>x.secondsOverHindsight===0).length,
      secondsRegret:distribution(gradeErrors.map(x=>x.secondsOverHindsight)),rows:gradeOnly},exactProfile:{selections:exactProfileHeldout,coverage:0},
      limitation:'No trained generalizing selector is claimed; abstention is counted as zero coverage, not success.'},
    estimationAudit:{groupRangeHits:estimateErrors.filter(x=>x.insideEstimatedRange).length,totalGroups:estimateErrors.length,rows:estimateErrors},
    theory:{workSpan:'docs/headcount-retest-20261103/method.zh.md',queryConditional:'docs/partition-research-20261103/sources/maas-official.txt',
      holdout:'docs/headcount-retest-20261103/method.zh.md',noBorrowedThresholds:true},
    limitations:['Repeated task templates are not independent new tasks.','Recorded qualification is task-specific, not universal semantic correctness.',
      'Different models, runtimes, contexts and co-load remain separate strata.','Missing usage is never zero; no exact token ratio without both complete records.',
      'No synthetic difficulty-to-headcount rule or probability is fitted from sparse observations.']};
  const folder=path.join(repo,'docs/allocation-quantification-20261103');await mkdir(folder,{recursive:true});
  await writeFile(path.join(folder,'quantification.json'),JSON.stringify(output,null,2)+'\n');
  await writeFile(path.join(folder,'historical-profiles.json'),JSON.stringify({schema:'allocation-empirical-profiles/v1',profiles,lookups,mappings,initialProfiles},null,2)+'\n');
  console.log(JSON.stringify({inventory:output.inventory,pairs,repeatStability:repeat,predictionAudit:prediction,holdout:output.taskFamilyHoldout,estimationAudit:output.estimationAudit,
    lookups:lookups.map(({profiles,...l})=>l),mappings:mappings.map(({profiles,...m})=>({...m,workers:profiles.map(p=>({workers:p.workers,attempts:p.attempts,qualified:p.qualified,seconds:p.seconds.mean,tokens:p.tokens.mean,tokensN:p.tokens.n}))}))},null,2));return output;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await quantify();

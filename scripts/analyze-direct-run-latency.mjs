import{readFile}from'node:fs/promises';
const [stateFile,runId]=process.argv.slice(2);
if(!stateFile||!runId)throw Error('需要状态文件和运行ID');
const state=JSON.parse(await readFile(stateFile,'utf8'));
const run=state.runs.find(run=>run.id===runId);
if(!run)throw Error('文件中不存在指定运行');
const timing=run.timing||{},rounds=timing.rounds||[],tools=timing.tools||[];
const intervals=tools.map(tool=>[Date.parse(tool.startedAt),Date.parse(tool.endedAt)])
 .filter(([a,b])=>Number.isFinite(a)&&Number.isFinite(b)&&b>=a).sort(([a],[b])=>a-b);
let toolUnionMs=0,start,end;
for(const [a,b]of intervals){if(start===undefined){start=a;end=b;}else if(a<=end)end=Math.max(end,b);else{toolUnionMs+=end-start;start=a;end=b;}}
if(start!==undefined)toolUnionMs+=end-start;
console.log(JSON.stringify({runId,status:run.status,phase:run.phase,createdAt:run.createdAt,
 attemptStartedAt:timing.startedAt,updatedAt:run.updatedAt,
 creationToLastUpdateMs:Date.parse(run.updatedAt)-Date.parse(run.createdAt),
 attemptToLastUpdateMs:Date.parse(run.updatedAt)-Date.parse(timing.startedAt),
 modelLoopMs:timing.totalMs,roundCount:rounds.length,modelRoundTotalMs:rounds.reduce((n,r)=>n+(r.totalMs||0),0),
 modelRequestWaitMs:rounds.reduce((n,r)=>n+(r.requestMs||0),0),toolUnionMs,
 tools:tools.map(({toolName,durationMs,executeMs,preHookMs,postHookMs})=>({toolName,durationMs,executeMs,preHookMs,postHookMs})),
 summaryRequests:(timing.summaryRequests||[]).length,error:run.error,
 delegationError:run.checkpoint?.pendingDelegation?.error,
 persistedPlan:run.checkpoint?.pendingDelegation?.jobs.map(({taskId,dependsOn,inputPaths})=>({taskId,dependsOn,inputPathsPersisted:Array.isArray(inputPaths)}))
},null,2));

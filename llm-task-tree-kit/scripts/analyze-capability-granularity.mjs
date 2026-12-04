import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const median=xs=>{const a=xs.filter(Number.isFinite).sort((a,b)=>a-b);return a.length?(a[Math.floor(a.length/2)]+a[Math.floor((a.length-1)/2)])/2:null;};
const ended=c=>['completed','failed','stopped'].includes(c.status);
const delivered=c=>c.status==='completed'&&c.quality?.ok===true;
const good=c=>delivered(c)&&c.eligible===true;
const tokens=c=>c.tokens?.complete?c.tokens.totalTokens:null;
export function analyzeCapability(data){
  const cases=data.cases||[],groups=[],versionValid=data.sourceUnchanged!==false;
  for(const family of data.design.families)for(const width of data.design.widths){
    const selected=cases.filter(c=>c.family===family&&c.width===width),done=selected.filter(ended),valid=versionValid?done.filter(good):[];
    const allReported=done.filter(c=>Number.isFinite(c.tokens?.totalTokens));
    groups.push({family,width,started:selected.length,ended:done.length,pending:selected.length-done.length,successes:valid.length,
      successRate:done.length?valid.length/done.length:null,qualifiedWallMedianMs:median(valid.map(c=>c.wallMs)),
      deliverySuccesses:done.filter(delivered).length,deliverySuccessRate:done.length?done.filter(delivered).length/done.length:null,
      qualifiedTokenMedian:median(valid.map(tokens)),reportedAttemptTokens:allReported.reduce((n,c)=>n+c.tokens.totalTokens,0),
      missingTokenSamples:done.filter(c=>!c.tokens?.complete).length,
      actualWorkers:done.map(c=>c.actualWorkers),quality:done.map(c=>({id:c.id,status:c.status,passed:c.quality?.passed,total:c.quality?.total,error:c.error||c.run?.error||'',modelMatched:c.modelMatched}))});
  }
  const pairs=[];
  if(data.design.allocation!=='automatic')for(const c of cases.filter(c=>c.width>1&&ended(c))){
    const single=cases.find(s=>s.family===c.family&&s.repeat===c.repeat&&s.width===1);
    const eligible=versionValid&&good(c)&&good(single||{});
    pairs.push({family:c.family,width:c.width,repeat:c.repeat,eligible,
      speedup:eligible?single.wallMs/c.wallMs:null,tokenRatio:eligible&&tokens(c)!==null&&tokens(single)!==null?tokens(c)/tokens(single):null,
      reason:eligible?'both-complete-and-qualified':!versionValid?'production-fingerprint-changed':!single?'single-agent-baseline-not-in-design':'failed-incomplete-or-quality-mismatch'});
  }
  const frontier=[];
  for(const family of data.design.families){
    const comparable=groups.filter(g=>g.family===family&&g.ended===data.design.repeats&&g.successes===g.ended&&g.missingTokenSamples===0&&g.qualifiedTokenMedian!==null);
    frontier.push({family,qualifiedConfigurations:comparable.length,observedNonDominated:comparable.filter(a=>!comparable.some(b=>b!==a&&b.qualifiedWallMedianMs<=a.qualifiedWallMedianMs&&b.qualifiedTokenMedian<=a.qualifiedTokenMedian&&(b.qualifiedWallMedianMs<a.qualifiedWallMedianMs||b.qualifiedTokenMedian<a.qualifiedTokenMedian))).map(g=>({width:g.width,wallMedianMs:g.qualifiedWallMedianMs,tokenMedian:g.qualifiedTokenMedian})),
      limitation:'two repeats are descriptive, not a validated universal ability boundary or production default'});
  }
  return {createdAt:new Date().toISOString(),sourceUnchanged:data.sourceUnchanged??null,finished:!!data.finishedAt,design:data.design,
    counts:{started:cases.length,ended:cases.filter(ended).length,delivered:cases.filter(delivered).length,qualified:versionValid?cases.filter(good).length:0,pending:cases.filter(c=>!ended(c)).length},groups,pairs,frontier};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const file=path.resolve(process.argv[2]);const result=analyzeCapability(JSON.parse(await readFile(file,'utf8')));
  await writeFile(file.replace(/\.json$/,'.analysis.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify({counts:result.counts,groups:result.groups.map(g=>({family:g.family,width:g.width,ended:g.ended,successes:g.successes,seconds:g.qualifiedWallMedianMs===null?null:g.qualifiedWallMedianMs/1000,tokens:g.qualifiedTokenMedian})),frontier:result.frontier},null,2));
}

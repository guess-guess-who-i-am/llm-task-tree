// Independent qualitative audit; work never reruns. Labels hidden from judge.
import {readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {reviewerPrompt,calibrationCases,parseGate,nodeEvidence} from './tree-memory-gate-v16.mjs';
import {sha} from './assistant-recall-memory-v27.mjs';
import {usageTotals} from './experiment-ide-handoff-global-contract.mjs';
const str={type:'string'},citation={type:'object',properties:{source:{type:'string',enum:['tree','dialogue','audit']},id:str,quote:str},required:['source','id','quote']};
const axis={type:'object',properties:{outcome:{type:'string',enum:['pass','fail','unknown']},reason:str,citations:{type:'array',items:citation}},required:['outcome','reason','citations']};
const schema={type:'object',properties:{axes:{type:'object',properties:{readability:axis,deduplication:axis,currentState:axis},required:['readability','deduplication','currentState']}},required:['axes']};
const runtimeFactory=async()=>({systemPrompt:'只独立评价输入证据，不执行工作或工具。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({context:'',blocked:false})});
async function run(){
 const input=process.argv.find(a=>a.startsWith('--input='))?.slice(8)||'docs/agent-context-research/assistant-recall-v34-matrix.json';
 const out=process.argv.find(a=>a.startsWith('--out='))?.slice(6)||input.replace(/\.json$/,'.quality-v35.json');
 const text=await readFile(input,'utf8'),study=JSON.parse(text),cfg=loadDeepSeekConfig(process.cwd());
 const env={MODEL_AGENT_MAIN_BASE_URL:cfg.baseUrl,MODEL_AGENT_MAIN_API_KEY:cfg.apiKey,MODEL_AGENT_MAIN_MODEL:cfg.model,MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:cfg.baseUrls.slice(1).join(','),MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_CONTEXT_WINDOW:String(cfg.contextWindowTokens)};
 const report={schema:'recall-quality/v35',sourceHash:sha(text),model:cfg.model,calibration:[],rows:[],startedAt:new Date().toISOString(),limitation:'Blinded to method name; calibrated LLM proxy, not human usability validation. Independent audit cost excluded from treatment. Explicit full history policy prevents the production host tree from contaminating calibration and synthetic review inputs.'};
 let queue=Promise.resolve();const save=()=>{const snapshot=JSON.stringify(report,null,2)+'\n';queue=queue.then(()=>writeFile(out,snapshot));return queue;};
 const ask=async(input)=>{
  const r=await startDeepSeekTurn({cwd:process.cwd(),environment:env,historyPolicy:'full',waitForCompletion:true,runtimeFactory,outputSchema:schema,
   systemPrompt:reviewerPrompt+'\n通过structured_result_submit提交上述axes；不要在普通文本输出JSON。',messages:[{role:'user',content:JSON.stringify(input)}]});
  const gate=r.status==='completed'?parseGate(r.structuredOutput||r.output,input,'reviewer'):{valid:false,error:r.error};
  return {status:r.status,...gate,...usageTotals([{timing:r.timing}]),timing:r.timing};
 };
 await Promise.all(calibrationCases().filter(c=>c.kind==='reviewer').map(async c=>{const a=await ask(c.input);report.calibration.push({id:c.id,expected:c.expected,correct:a.valid&&Object.entries(c.expected).every(([k,v])=>a.value.axes[k].outcome===v),...a});await save();}));
 report.calibrated=report.calibration.every(c=>c.correct);await save();if(!report.calibrated)return report;
 await Promise.all(study.rows.filter(r=>r.success&&r.status==='completed').map(async row=>{
  const md=await readFile(path.join(row.workspace,'task-tree.md'),'utf8');
  const input={tree:nodeEvidence(md),dialogue:row.archive.map((m,i)=>({id:'m'+i,role:m.role,content:m.content})),audit:row.audits.map(a=>({id:'stage-'+a.stage,content:JSON.stringify(a.checks)}))};
  const a=await ask(input);report.rows.push({trial:row.trial,caseId:row.caseId,method:row.method,treeHash:sha(md),...a});await save();
 }));
 report.finishedAt=new Date().toISOString();await save();return report;
}
if(!process.argv.includes('--run'))throw Error('EXPLICIT_RUN_REQUIRED');
if(!process.argv.includes('--network-ready')){const c=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});process.exitCode=await new Promise((res,rej)=>{c.once('error',rej);c.once('close',res);});}
else {const r=await run();console.log(JSON.stringify({calibrated:r.calibrated,rows:r.rows.length,allPass:r.rows.filter(x=>x.valid&&Object.values(x.value.axes).every(a=>a.outcome==='pass')).length}));}



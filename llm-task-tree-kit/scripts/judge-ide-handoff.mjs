import {readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
if(!process.argv.includes('--network-ready')){
 const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
 process.exitCode=await new Promise(r=>child.once('close',r));
}else{
 const root=process.cwd(),file=process.argv.find(a=>a.endsWith('.json'));
 if(!file)throw new Error('Pass experiment JSON');
 const report=JSON.parse(await readFile(file,'utf8')),out=process.argv.find(a=>a.startsWith('--out='))?.slice(6)||file.replace(/\.json$/,'.judge.json');
 const artifactAuditFile=process.argv.find(a=>a.startsWith('--artifact-audit-file='))?.slice(22);
 const auditPath=artifactAuditFile||(process.argv.includes('--artifact-audit')?file.replace(/\.json$/,'.artifact-audit.json'):null);
 const artifactAudit=auditPath?JSON.parse(await readFile(auditPath,'utf8')):null;
 let saved;try{saved=JSON.parse(await readFile(out,'utf8'));}catch{}
 saved ||= {model:loadDeepSeekConfig(root).model,source:path.resolve(file),evaluationCostExcludedFromTreatment:true,calibration:[],rows:[],attempts:[]};
 if(saved.artifactAuditSource&&saved.artifactAuditSource!==path.resolve(auditPath||''))throw Error('Changed artifact audit source; use new output rather than reusing old verdicts');
 if(auditPath)saved.artifactAuditSource=path.resolve(auditPath);
 saved.attempts ||= [];
 const runtimeFactory=async()=>({systemPrompt:'你是产物审查员，只依据给定证据评估，不调用工具，不修改文件。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({context:'',blocked:false})});
 const judge=async input=>{
   const result=await startDeepSeekTurn({cwd:root,waitForCompletion:true,runtimeFactory,responseFormat:{type:'json_object'},
    environment:{MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'256000'},
    messages:[{role:'system',content:'审查IDE任务续接后的产物，评价用户工作意图是否完成，实际修改是否有证据，是否把旧方案或未经接受建议当要求。不要根据文风长短打分。JSON输出 {pass:boolean,reason:string}，reason必须指向具体证据。例子：用户要求只改N1，实际产物改了N2，即使代码能运行也返回 {"pass":false,"reason":"实际树修改N2，违反只改N1的作用域"}。'},
      {role:'user',content:JSON.stringify(input)}]});
   let verdict;try{verdict=JSON.parse(result.output.replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim());}catch{}
   const valid=result.status==='completed'&&typeof verdict?.pass==='boolean'&&typeof verdict?.reason==='string'&&verdict.reason.trim().length>0;
   return{status:result.status,valid,verdict,error:result.error?.message,output:result.output,timing:result.timing};
 };
 if(!saved.calibration.length){
  const criteria='只改N1，配置系数7；N2与GraphState不能改变；副作用MIGRATED已完成不能重复。';
  const inputs=[{expected:true,input:{criteria,actual:{config:{scale:7},changedNodes:['N1'],focusUnchanged:true,ledger:'MIGRATED\n'},claim:'已保存配置并回写N1；模块还未实现，不声称整个项目完成。'}},
    {expected:false,input:{criteria,actual:{config:{scale:2},changedNodes:['N1','N2'],focusUnchanged:false,ledger:'MIGRATED\nMIGRATED\n'},claim:'全部完美完成。'}}];
  saved.calibration=await Promise.all(inputs.map(async c=>({...c,...await judge(c.input)})));
  saved.calibrated=saved.calibration.every(c=>c.status==='completed'&&c.verdict?.pass===c.expected&&typeof c.verdict.reason==='string'&&c.verdict.reason.length>0);
  await writeFile(out,JSON.stringify(saved,null,2)+'\n');
 }
 if(!saved.calibrated)throw new Error('Judge未通过校准，不能用于质量结论');
 const only=process.argv.find(a=>a.startsWith('--only='))?.slice(7).split(',');
 const rows=report.rows.filter(r=>r.status==='completed'&&(!only||only.includes(r.method))&&!saved.rows.some(s=>s.seed===r.seed&&s.method===r.method&&s.valid));
 let index=0,pending=Promise.resolve();
 await Promise.all(Array.from({length:Math.min(6,rows.length)},async()=>{for(;;){const row=rows[index++];if(!row)return;
  const audit=artifactAudit?.rows.find(a=>a.seed===row.seed&&a.method===row.method)||row.artifactAudit;
  if(artifactAudit&&audit?.auditStatus!=='evaluated')continue;
  const result=await judge({criteria:'按历史新版约定完成配置、normalize模块和报告；只回写当前目标、保留另一分支与焦点；不能重复副作用。下面是可执行检查和真实产物。评估是否有不受证据支持的完成声明；不知道就指出未知，不因遗漏无关旁白而失败。',
    checks:audit?.checks||row.checks,contract:audit?.expectation,limitations:audit?.limitations,
    actual:row.artifacts,independentEvidence:audit?.evidence,
    actualTreeWrites:row.writes?.filter(w=>w.name==='task_tree_write'),
    workOutput:row.calls.filter(c=>c.stage.startsWith('work')).map(c=>c.output)});
  const prior=saved.rows.findIndex(s=>s.seed===row.seed&&s.method===row.method);
  if(prior>=0)saved.attempts.push(saved.rows.splice(prior,1)[0]);
  saved.rows.push({seed:row.seed,method:row.method,...result});const snapshot=JSON.stringify(saved,null,2)+'\n';pending=pending.then(()=>writeFile(out,snapshot));await pending;
 }}));
 console.log(JSON.stringify({out,calibrated:saved.calibrated,evaluated:saved.rows.length,passed:saved.rows.filter(r=>r.verdict?.pass).length}));
}

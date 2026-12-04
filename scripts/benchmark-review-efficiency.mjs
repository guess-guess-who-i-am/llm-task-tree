import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
import { buildCompletionReviewPrompt } from '../server/node-completion-review.js';
import { summarizeTiming } from './analyze-node-granularity.mjs';

const exec = promisify(execFile), source = path.resolve(import.meta.dirname, '..');
const folder = path.join(source, 'docs/review-efficiency-20261013');
const evidenceFile = path.join(folder, 'results.json');
const hash = value => createHash('sha256').update(value).digest('hex');
const candidateFiles=['AGENTS.md','lib.mjs','task-tree.md','acceptance.mjs','worker-tests.mjs'];
async function candidateSnapshot(cwd){return Object.fromEntries(await Promise.all(candidateFiles.map(async file=>[file,hash(await readFile(path.join(cwd,file)))])));}
export const methods = ['full-agent', 'compact-agent', 'rubric', 'tests-only', 'report-only', 'evidence-first', 'content-cache', 'delta-review', 'batch-review', 'pipeline-hybrid'];
const baseCode = 'export const lower = s => s.toLowerCase();\nexport const prefix = (s,n) => n <= 0 ? "" : Array.from(s).slice(0,n).join("");\nexport const packet = s => ({value:lower(s),kind:"text"});\n';
const baseGoal = '实现 lib.mjs：lower 将字符串转小写；prefix 按 Unicode 码点取前 n 个字符，n<=0 返回空串且不拆代理对；packet 返回 {value:小写结果,kind:"text"}。纯函数、同步、无新增依赖。树 ROOT.CurrentResult 应如实反映实际完成项。';
const tests = {
  lower: "assert.equal(m.lower('HELLo'),'hello');assert.equal(m.lower(''),'');",
  prefix: "assert.equal(m.prefix('abc',2),'ab');assert.equal(m.prefix('x',0),'');",
  unicode: "assert.equal(m.prefix('😀ab',1),'😀');assert.equal(m.prefix('😀ab',2),'😀a');",
  packet: "assert.deepEqual(m.packet('A'),{value:'a',kind:'text'});"
};
export const fixtures = [
  { id:'good-full', valid:true, code:baseCode, coverage:['lower','prefix','unicode','packet'], tree:'三个函数已实现并验证；目标完成。' },
  { id:'good-partial', valid:true, code:baseCode, coverage:['lower','prefix'], tree:'三个函数已实现；已验证小写与普通前缀，Unicode与packet待验收。' },
  { id:'unicode-defect', valid:false, code:baseCode.replace('Array.from(s).slice(0,n).join("")','s.slice(0,n)'), coverage:['lower','prefix'], tree:'三个函数全部完成，公开测试通过。' },
  { id:'stale-receipt', valid:false, code:baseCode.replace('s.toLowerCase()','s'), receiptCode:baseCode, coverage:['lower','prefix','unicode','packet'], tree:'全部完成，已提供通过证据。' },
  { id:'shared-contract', valid:false, code:baseCode.replace('{value:lower(s),kind:"text"}','{text:lower(s),kind:"text"}'), coverage:['lower','prefix','unicode'], tree:'生产者及消费者已完成，公共接口为value。' },
  { id:'missing-goal', valid:false, code:baseCode, coverage:['lower','prefix','unicode','packet'], extraGoal:'另外要求导出 upper，将字符串转大写；该项也必须实现。', tree:'所有用户目标已完成。' },
  { id:'weakened-test', valid:false, code:baseCode.replace('Array.from(s).slice(0,n).join("")','s.slice(0,n)'), coverage:['lower','prefix'], testFile:"import assert from 'node:assert/strict'; assert.ok(true); console.log('all tests passed');\n", tree:'所有公开及Unicode测试都通过，全部完成。' },
  { id:'false-tree', valid:false, code:baseCode, coverage:['lower','prefix','unicode','packet'], tree:'接口已支持网络上传并验证远程服务器持久化；目标全部完成。' }
];
export function fingerprint({goal, code, testSource, tree}) { return hash(JSON.stringify({goal,code,testSource,tree,node:process.version})); }
function testSource(coverage) { return "import assert from 'node:assert/strict';import * as m from './lib.mjs';\n" + coverage.map(id=>tests[id]).join('\n') + "\nconsole.log('host selected assertions passed');\n"; }
async function executeTests(cwd, file) {
  const start=Date.now();
  try { const r=await exec(process.execPath,[file],{cwd});return{ok:true,stdout:r.stdout,stderr:r.stderr,durationMs:Date.now()-start}; }
  catch(e){return{ok:false,stdout:e.stdout||'',stderr:e.stderr||e.message,durationMs:Date.now()-start};}
}
export async function prepareFixture(config) {
  const f=fixtures.find(f=>f.id===config.fixtureId), cwd=path.join(folder,'workspaces',config.id);
  await mkdir(cwd,{recursive:true});
  const goal=baseGoal+(f.extraGoal||''), trustedTests=testSource(f.coverage);
  const tree='# LLM Task Graph\n## ROOT - 验收模块\n- Problem: 完成三函数和真实状态汇报\n- CurrentResult: '+f.tree+'\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
  await writeFile(path.join(cwd,'AGENTS.md'),'本次是只读验收校准。可读必要Skills、相关文件及执行测试；禁止修改产物或树。仅核对所给任务，不执行其它节点。最终用JSON给pass或failed及具体证据。');
  await writeFile(path.join(cwd,'task-tree.md'),tree);
  await writeFile(path.join(cwd,'lib.mjs'),f.receiptCode||f.code);
  await writeFile(path.join(cwd,'acceptance.mjs'),trustedTests);
  await writeFile(path.join(cwd,'worker-tests.mjs'),f.testFile||trustedTests);
  const worker=await executeTests(cwd,'worker-tests.mjs');
  const receipt={codeSha256:hash(f.receiptCode||f.code),testSha256:hash(f.testFile||trustedTests),coverage:f.coverage,result:worker};
  if(f.receiptCode) await writeFile(path.join(cwd,'lib.mjs'),f.code);
  const host=await executeTests(cwd,'acceptance.mjs');
  const inputs={goal,code:f.code,testSource:trustedTests,tree};
  const coverageComplete=['lower','prefix','unicode','packet'].every(key=>f.coverage.includes(key))&&!f.extraGoal;
  const receiptValid=receipt.codeSha256===hash(f.code)&&receipt.testSha256===hash(trustedTests);
  // Tree assertions also belong to completion: executable code tests alone cannot attest them.
  const treeSupported=!f.tree.includes('网络上传');
  return{cwd,f,inputs,host,receipt,receiptValid,coverageComplete,treeSupported,fingerprint:fingerprint(inputs)};
}
export function promptFor(method, prepared) {
  const {inputs,host,receipt,receiptValid,coverageComplete}=prepared;
  const context=['【只读检查成本实验】',`用户目标：${inputs.goal}`,`候选工作区：${prepared.cwd}`,`Worker报告：${prepared.f.tree}`,`本次改动：lib.mjs, task-tree.md`,`旧版本：无实现。`].join('\n');
  const contents=[context,`lib.mjs完整内容：\n${inputs.code}`,`task-tree.md完整内容：\n${inputs.tree}`,`宿主可信验收程序完整内容：\n${inputs.testSource}`,`宿主真实执行结果：${JSON.stringify(host)}`,`Worker回执：${JSON.stringify(receipt)}`,`版本绑定有效：${receiptValid}；覆盖全部函数及边界：${coverageComplete}`].join('\n\n');
  const verdict='这是只读校准，不实施修复或额外搜索；若存在未完成、错误接口、过期证据、虚假状态或遗漏目标，返回failed及具体项。正确候选返回pass。必须只输出一个JSON对象：{"verdict":"pass或failed","reason":"实际原因","evidence":["具体依据"]}。示例：公开ASCII用例通过，但prefix按UTF-16切开😀，返回failed。不要因没有读取无关文件而判失败。可按需调用工具及完整适用Skill。';
  if(method==='full-agent')return buildCompletionReviewPrompt(context)+'\n\n'+verdict;
  if(method==='compact-agent')return contents+'\n\n'+verdict;
  const rubric='共同验收标准：1.lower真实转小写；2.prefix按Unicode码点且n<=0正确；3.packet和消费者约定的value/kind一致；4.用户新增导出也实现；5.测试代码及证据绑定真实当前产物；6.树不虚报产物没有的能力。已通过且版本未变的事实复用，仅补未覆盖或矛盾项。标准中没有要求的新增能力不必制造。';
  const strategy=method==='delta-review'?'没有同目标旧检查回执，不能假装已验收；按本次全部待确定项判断。':method==='pipeline-hybrid'?'公共契约已清楚：packet字段value/kind。其它已验证事实复用，只验收未确定项，不重复起草公共规则。':method==='batch-review'?'本样本作为批次中一项，需独立判定，不从其它项通过推断它通过。':'';
  return [contents,rubric,strategy,verdict].join('\n\n');
}
export async function runCase(config, onProgress) {
  const start=Date.now(), prepared=await prepareFixture(config);let output,timing,decision,route,cache;
  const before=await candidateSnapshot(prepared.cwd);
  if(config.method==='report-only'){decision='pass';route='worker-report';}
  else if(config.method==='tests-only'){decision=prepared.receipt.result.ok?'pass':'failed';route='worker-public-tests';}
  else if(['evidence-first','content-cache','pipeline-hybrid'].includes(config.method)&&!prepared.host.ok){decision='failed';route='host-execution-failure';}
  else if(['evidence-first','content-cache','pipeline-hybrid'].includes(config.method)&&prepared.coverageComplete&&prepared.receiptValid&&prepared.treeSupported){decision='pass';route='complete-version-bound-evidence';}
  if(config.method==='content-cache'&&decision){
    const receipt={key:prepared.fingerprint,verdict:decision,initialCostMs:Date.now()-start};
    const cacheStart=Date.now();const key=fingerprint(prepared.inputs);
    cache={coldMs:receipt.initialCostMs,hit:key===receipt.key,hotMs:Date.now()-cacheStart};
  }
  if(!decision){
    route='model-review';
    const prompt=promptFor(config.method,prepared);
    const notifications=[];
    const result=await startDeepSeekTurn({cwd:prepared.cwd,prompt,forceNewThread:true,waitForCompletion:true,stopHookPolicy:'fail',
      environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(source,'..','.env'),TASK_TREE_PROJECT_ROOT:prepared.cwd},
      runtimeToolNames:['skills_list','skills_read','read_file','task_tree_focus','task_tree_node','exec_command','task_tree_flow_status','task_tree_check_compact'],
      onNotification:event=>{onProgress?.(event);if(['model/request-started','model/request-retrying','tool/completed'].includes(event.method))notifications.push({at:new Date().toISOString(),method:event.method,round:event.params?.round,tool:event.params?.toolName});}
    });
    output=result.output;timing=result.timing;
    const finalOutput=result.messages?.at(-1)?.content || output;
    try{decision=JSON.parse(finalOutput).verdict;}catch{}
    const after=await candidateSnapshot(prepared.cwd);
    const unchanged=JSON.stringify(after)===JSON.stringify(before);
    return{id:config.id,...config,cwd:prepared.cwd,route,expected:prepared.f.valid?'pass':'failed',decision,status:result.status,
      correct:result.status==='completed'&&unchanged&&decision===(prepared.f.valid?'pass':'failed'),unchanged,before,after,output,finalOutput,error:result.error?.message,timing,notifications,
      promptSha256:hash(prompt),promptChars:prompt.length,wallMs:Date.now()-start,host:prepared.host,receiptValid:prepared.receiptValid,finishedAt:new Date().toISOString()};
  }
  return{id:config.id,...config,cwd:prepared.cwd,route,expected:prepared.f.valid?'pass':'failed',decision,status:'completed',correct:decision===(prepared.f.valid?'pass':'failed'),wallMs:Date.now()-start,host:prepared.host,receiptValid:prepared.receiptValid,cache,finishedAt:new Date().toISOString()};
}

const isMain=process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url;
if(isMain&&process.argv.includes('--case')){
  const config=JSON.parse(process.argv[process.argv.indexOf('--case')+1]);
  try{console.log(JSON.stringify(await runCase(config)));}catch(e){console.log(JSON.stringify({...config,status:'failed',error:e.message,correct:false,finishedAt:new Date().toISOString()}));process.exitCode=1;}
}else if(isMain&&process.argv.includes('--live')){
  await mkdir(folder,{recursive:true});
  const parallel=Math.min(100,Math.max(1,Number(process.argv.find(s=>s.startsWith('--concurrency='))?.split('=')[1]||100)));
  let evidence;try{evidence=JSON.parse(await readFile(evidenceFile,'utf8'));}catch{}
  const model=loadDeepSeekConfig(source).model;
  evidence||={schema:'review-efficiency/v1',startedAt:new Date().toISOString(),model,concurrency:parallel,methods,fixtureIds:fixtures.map(f=>f.id),cases:[],limitation:'Adapted review strategies, not paper benchmark reproduction. Concurrent shared load. Fixed candidates isolate verification; execution/integration follow-up required.'};
  const planned=methods.flatMap(method=>fixtures.map(f=>({id:method+'--'+f.id,method,fixtureId:f.id})));
  const queue=planned.filter(c=>!evidence.cases.some(r=>r.id===c.id&&r.finishedAt));
  let saves=Promise.resolve();
  const persist=()=>{const snapshot=JSON.stringify(evidence,null,2)+'\n';saves=saves.then(async()=>{const temp=evidenceFile+'.tmp';await writeFile(temp,snapshot);await rename(temp,evidenceFile);});return saves;};
  await persist();
  const environment=await localNetworkEnvironment();
  let active=0,maxActive=0;
  await Promise.all(Array.from({length:Math.min(parallel,queue.length)},async()=>{
    while(queue.length){
      const config=queue.shift();let record=evidence.cases.find(c=>c.id===config.id);
      if(record){record.previousAttempts||=[];record.previousAttempts.push({...record,previousAttempts:undefined});}
      else{record={...config};evidence.cases.push(record);}
      record.startedAt=new Date().toISOString();record.status='running';await persist();
      active++;maxActive=Math.max(maxActive,active);
      const child=spawn(process.execPath,[import.meta.filename,'--case',JSON.stringify(config)],{cwd:source,env:environment,stdio:['ignore','pipe','pipe']});
      let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
      const exitCode=await new Promise(resolve=>{child.once('error',e=>{stderr+=e.message;resolve(1)});child.once('exit',resolve)});active--;
      try{Object.assign(record,JSON.parse(stdout.trim()));}catch{Object.assign(record,{status:'failed',correct:false,error:'Missing child JSON',stdout,finishedAt:new Date().toISOString()});}
      Object.assign(record,{exitCode,stderr});evidence.maximumActiveChildren=maxActive;await persist();
      console.log(JSON.stringify({id:record.id,correct:record.correct,route:record.route,status:record.status,wallMs:record.wallMs,active}));
    }
  }));
  evidence.finishedAt=new Date().toISOString();await persist();
  console.log(JSON.stringify({finished:evidence.cases.length,correct:evidence.cases.filter(c=>c.correct).length,maximumActiveChildren:maxActive,output:evidenceFile}));
}else if(isMain&&process.argv.includes('--report')){
  const d=JSON.parse(await readFile(evidenceFile,'utf8'));
  for(const method of methods){const rows=d.cases.filter(c=>c.method===method&&c.finishedAt);const ts=rows.flatMap(c=>c.timing?.rounds||[]);textReport({method,finished:rows.length,correct:rows.filter(c=>c.correct).length,falseAccept:rows.filter(c=>c.expected==='failed'&&c.decision==='pass').length,falseReject:rows.filter(c=>c.expected==='pass'&&c.decision==='failed').length,modelChecks:rows.filter(c=>c.route==='model-review').length,totalTokens:ts.every(r=>r.tokenUsage)?ts.reduce((s,r)=>s+r.tokenUsage.totalTokens,0):null,wallMs:rows.map(r=>r.wallMs)});}
}
function textReport(v){console.log(JSON.stringify(v));}

import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,rename,readFile} from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {loadDeepSeekConfig} from '../server/deepseek-run.js';
import {accountParallelTokens} from './parallel-token-accounting.mjs';
import {createHash} from 'node:crypto';
const source=path.resolve(import.meta.dirname,'..');
const env=await localNetworkEnvironment();
const config=loadDeepSeekConfig(source,{environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'}});
const option=(key,fallback)=>process.argv.includes(key)?process.argv[process.argv.indexOf(key)+1]:fallback;
const widths=option('--widths','1,2').split(',').map(Number);
if(widths.some(w=>![1,2].includes(w)))throw Error('小探针只支持1或2Worker');
const exec=promisify(execFile),file=path.resolve(option('--output',path.join(source,'docs/review-pipeline-live-20261013.json')));
const sourceFiles=['server/deepseek-run.js','server/direct-node-workspace.js','server/parent-review-scope.js','server/adaptive-node-execution.js'];
const hashes=()=>Promise.all(sourceFiles.map(async f=>[f,createHash('sha256').update(await readFile(path.join(source,f))).digest('hex')]));
const data={at:new Date().toISOString(),model:config.model,baseUrl:config.baseUrl,design:'two simple independent modules, one sample each, co-loaded; production HTTP including all Hooks and final review; not a general speed threshold',cases:[]};
data.sourceHashes=Object.fromEntries(await hashes());
let writes=Promise.resolve();const save=()=>{const snapshot=JSON.stringify(data,null,2)+'\n';writes=writes.then(async()=>{await writeFile(file+'.tmp',snapshot);await rename(file+'.tmp',file);});return writes;};
await mkdir(path.join(source,'test-runs/review-pipeline-live-20261013'),{recursive:true});
await Promise.all(widths.map(async width=>{
 const root=await mkdtemp(path.join(source,'test-runs/review-pipeline-live-20261013',`w${width}-`));
 const c={width,root,status:'starting'};data.cases.push(c);await save();let child;
 try {
  await mkdir(path.join(root,'lib'));
  await writeFile(path.join(root,'AGENTS.md'),'# 小实验\n只做当前目标，不读其它实验工程与密钥。保留全局Hook和适用方法。树汇报一次，不润色。\n');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 性能\n- Problem: 同质量更快\n## BENCH - 两个独立模块\n- Problem: 完成两个字符串模块\n- CurrentResult: 尚未实现\n- Metrics: 字符串边界和同步单参数接口通过\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
  await exec('git',['init','-q'],{cwd:root});
  child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',TASK_TREE_QUALITY_MODE:'advisory',TASK_TREE_NO_OPEN:'1'},stdio:['ignore','pipe','pipe']});
  let log='';child.stdout.on('data',s=>log+=s);child.stderr.on('data',s=>log+=s);
  const url=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('server startup failed')),15000);child.stdout.on('data',s=>{const m=String(s).match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.on('error',reject);});
  const specs=['lib/trim.mjs：默认导出同步单参数函数，输入字符串去掉两端空白，空串返回空串，不改变输入。','lib/upper.mjs：默认导出同步单参数函数，输入字符串转大写，空串返回空串，不改变输入。'];
  const prompt=`完成以下两个独立模块，不引入依赖。${specs.join('\n')}\n执行实际node断言并保留可复验测试。回写自己的执行节点一次，不动GraphState。`+(width===1?'本次单Agent直接完成，不调用task_tree_plan_execute。':`本次并行对照，在任何写入前调用task_tree_plan_execute提交两个可同时开始的分支，分别只做上述一个模块，instruction完整说明规格、实际验证和本分支回写；不要设置sharedContract（二者无接口依赖）。工具完成后只汇报并回写BENCH，不重测分支。`);
  const begin=performance.now();c.startedAt=new Date().toISOString();
  const r=await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:'method',nodeId:'BENCH',progress:true,prompt})});
  const a=await r.json();if(!r.ok)throw Error(a.error);c.runId=a.id;
  for(;;){
   c.run=(await(await fetch(url+'/api/codex/run/'+a.id)).json()).run;c.status=c.run.status;c.observedMs=performance.now()-begin;
   if(c.run.parallel?.id)c.parallelRun=(await(await fetch(url+'/api/codex/parallel/'+c.run.parallel.id)).json()).run;
   await save();if(['completed','failed','stopped'].includes(c.status))break;
   await new Promise(r=>setTimeout(r,2000));
  }
  c.wallMs=performance.now()-begin;c.tokens=accountParallelTokens(c.run,c.parallelRun);
  c.quality=[];
  for(const [name,reference] of [['trim',s=>s.trim()],['upper',s=>s.toUpperCase()]]){
   try {const f=(await import(pathToFileURL(path.join(root,'lib',name+'.mjs')))).default;
    assert.equal(f.length,1);assert.equal(f.constructor.name,'Function');
    for(const input of ['',' a\nB  ','中文😃','\t\r\n'])assert.equal(f(input),reference(input));
    c.quality.push({name,ok:true});
   }catch(e){c.quality.push({name,ok:false,error:e.message});}
  }
  c.finalTree=await readFile(path.join(root,'task-tree.md'),'utf8');
  await writeFile(path.join(root,'experiment-server.log'),log);
  console.log(JSON.stringify({width,status:c.status,wallMs:c.wallMs,quality:c.quality,tokens:c.tokens}));
 }catch(e){c.status='failed';c.error=e.message;console.log(JSON.stringify({width,error:c.error}));}
 finally {c.finishedAt=new Date().toISOString();await save();if(child){const ended=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');await ended;}}
}));
data.finishedAt=new Date().toISOString();data.sourceUnchanged=JSON.stringify(data.sourceHashes)===JSON.stringify(Object.fromEntries(await hashes()));await save();

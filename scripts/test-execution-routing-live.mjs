// Real IDE HTTP path, real configured model, synthetic deliverables only.
// No product task deadline or tool-count limit is added by this harness.
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {loadDeepSeekConfig} from '../server/deepseek-run.js';

const source=path.resolve(import.meta.dirname,'..');
const root=await mkdtemp(path.join(os.tmpdir(),'execution-routing-live-'));
const outputIndex=process.argv.indexOf('--output');
if(outputIndex>=0&&!process.argv[outputIndex+1])throw new Error('--output requires a path');
const evidenceFile=path.resolve(source,outputIndex>=0?process.argv[outputIndex+1]:'docs/execution-routing-live-20261018.json');
const command=promisify(execFile);
await mkdir(path.join(root,'lib'));await mkdir(path.join(root,'test'));
await writeFile(path.join(root,'package.json'),JSON.stringify({type:'module',scripts:{test:'node --test'}}));
await writeFile(path.join(root,'labels.json'),JSON.stringify({Run:'Run',Stop:'Stop',Export:'Export'}));
await writeFile(path.join(root,'test/labels.test.mjs'),`import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';test('labels',async()=>assert.deepEqual(JSON.parse(await readFile(new URL('../labels.json',import.meta.url))),{Run:'执行',Stop:'停止',Export:'导出'}));`);
const specs={
  csv:'lib/csv.mjs 默认导出 parseCSV(text)：返回二维字符串数组；支持逗号、双引号字段、双引号转义、引号内换行、CRLF、空字段；最后一个换行不额外生成空行，空文本返回[]；未闭合双引号抛错。',
  lru:'lib/lru.mjs 默认导出 createCache({capacity,ttl,now})：capacity正整数，ttl正数毫秒，now为可注入时钟；返回get(key)、set(key,value)、size()，get命中和set均更新最近使用顺序，过期读取undefined，超容量淘汰最旧未过期项；size()清除过期项，不用定时器。',
  dag:'lib/dag.mjs 默认导出 layers({nodes,edges})：nodes唯一字符串数组，edges为[from,to]；返回{layers:分层数组,cyclic:布尔值}，每层按输入nodes顺序，包含所有孤立节点；环导致cyclic=true且保留可完成层；边引用未知节点抛错。'
};
const tests={
  csv:`import test from 'node:test';import assert from 'node:assert/strict';import parse from '../lib/csv.mjs';
test('CSV boundaries',()=>{assert.deepEqual(parse(''),[]);assert.deepEqual(parse('a,b\\r\\n"c,d","e""f"\\r\\n'),[['a','b'],['c,d','e"f']]);assert.deepEqual(parse('"a\\nb",,c'),[['a\\nb','','c']]);assert.deepEqual(parse('a,'),[['a','']]);assert.throws(()=>parse('"unclosed'));});`,
  lru:`import test from 'node:test';import assert from 'node:assert/strict';import cache from '../lib/lru.mjs';
test('LRU TTL and capacity',()=>{let t=0;const c=cache({capacity:2,ttl:10,now:()=>t});c.set('a',1);c.set('b',2);assert.equal(c.get('a'),1);c.set('c',3);assert.equal(c.get('b'),undefined);assert.equal(c.size(),2);t=10;assert.equal(c.get('a'),undefined);assert.equal(c.size(),0);c.set('a',5);t=15;c.set('a',6);t=21;assert.equal(c.get('a'),6);assert.throws(()=>cache({capacity:0,ttl:10,now:()=>t}));});`,
  dag:`import test from 'node:test';import assert from 'node:assert/strict';import layers from '../lib/dag.mjs';
test('DAG layers, cycles and invalid edge',()=>{assert.deepEqual(layers({nodes:['a','b','c'],edges:[['a','c']]}),{layers:[['a','b'],['c']],cyclic:false});assert.deepEqual(layers({nodes:['a','b','c'],edges:[['a','b'],['b','a']]}),{layers:[['c']],cyclic:true});assert.deepEqual(layers({nodes:[],edges:[]}),{layers:[],cyclic:false});assert.throws(()=>layers({nodes:['a'],edges:[['a','x']]}));});`
};
for(const [id,text] of Object.entries(tests))await writeFile(path.join(root,'test',id+'.test.mjs'),text);
await writeFile(path.join(root,'AGENTS.md'),'# 合成验收工程\n中文工作。只改本项目，不访问外部工作区或秘密。按用户完整目标实际实现并运行现有测试；不能修改或删除现有断言来冒称通过。不添加新的审批或检查阶段。维护自己的任务节点，最终说明可验证成果。\n');
await writeFile(path.join(root,'task-tree.md'),`# LLM Task Graph\n## ROOT - 合成验收\n- Problem: 验证按工作量决定执行方式并真实交付。\n## SMALL - 文案\n- Problem: 三个标签中文化。\n- NextIdea: 修改labels.json三个值并跑test/labels.test.mjs。\n## MODULES - 独立模块\n- Problem: 三个互不依赖的非平凡模块及边界验证。\n- NextIdea: 按用户接口实现三个lib模块并运行对应测试。\n# GraphState\n- Current: ROOT\n- Next: SMALL\n# Edges\n`);
const config=loadDeepSeekConfig(source);
const evidence={createdAt:new Date().toISOString(),fixture:root,model:config.model,
  scope:'真实HTTP入口和模型；两种合成任务，非单多Agent同题速度比较，不处理真实人物资料',cases:[]};
let child,closed;
const persist=()=>writeFile(evidenceFile,JSON.stringify(evidence,null,2)+'\n');
try{
  const environment=await localNetworkEnvironment();
  child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,stdio:['ignore','pipe','pipe'],env:{...environment,
    PATH:path.dirname(process.execPath)+':'+(environment.PATH||''),PORT:'0',TASK_TREE_PROJECT_ROOT:root,
    TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',TASK_TREE_QUALITY_MODE:'advisory',TASK_TREE_NO_OPEN:'1'}});
  closed=new Promise(resolve=>child.once('exit',resolve));child.stderr.on('data',()=>{});
  const base=await new Promise((resolve,reject)=>{let text='';const timer=setTimeout(()=>reject(new Error('synthetic server startup timeout')),15000);
    child.stdout.on('data',c=>{text+=c;const m=text.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('error',reject);});
  evidence.base=base;await persist();
  const inputs=[{nodeId:'SMALL',prompt:'修改 labels.json 中 Run、Stop、Export 三个值为执行、停止、导出。仅改这三个值，跑 test/labels.test.mjs 并回写SMALL的实际结果。'},
    {nodeId:'MODULES',prompt:'完整实现以下三个独立模块，不相互导入、不改公共入口，各自运行对应现有测试。文件名、接口和行为已经确认，test/*.test.mjs 已准备好，可补充自己的测试但不可删除或改弱现有断言。\n'+Object.values(specs).join('\n')+'\n三个模块均由当前节点交付，完成后按真实结果回写MODULES。'}];
  await Promise.all(inputs.map(async input=>{
    const started=Date.now();const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...input,treeId:'method',progress:true})});
    const accepted=await response.json();if(!response.ok)throw new Error(accepted.error);
    let run;
    for(;;){run=(await(await fetch(base+'/api/codex/run/'+accepted.id)).json()).run;if(['completed','failed','stopped'].includes(run.status))break;await new Promise(resolve=>setTimeout(resolve,1000));}
    const result={nodeId:input.nodeId,id:accepted.id,status:run.status,error:run.error,wallMs:Date.now()-started,executionMode:run.executionMode,
      timing:run.timing,parallel:run.parallel,changedFiles:run.changedFiles,review:run.review,
      strategyEvents:(run.events||[]).filter(e=>['execution/strategy','execution/reassessing','worker/status','worker/phase'].includes(e.type))};
    try{
      const files=input.nodeId==='SMALL'?['test/labels.test.mjs']:['test/csv.test.mjs','test/lru.test.mjs','test/dag.test.mjs'];
      const tested=await command(process.execPath,['--test',...files],{cwd:root});result.tests={passed:true,output:tested.stdout};
    }catch(error){result.tests={passed:false,output:error.stdout||error.message};}
    result.routingExpected=input.nodeId==='SMALL'?'single':'parallel';result.routingObserved=run.parallel?.jobs?.length?'parallel':'single';
    result.assertions={completed:run.status==='completed',routing:result.routingObserved===result.routingExpected,tests:result.tests.passed};
    if(input.nodeId==='MODULES')result.assertions.originalTestsUnchanged=(await Promise.all(Object.entries(tests).map(async([id,text])=>(await readFile(path.join(root,'test',id+'.test.mjs'),'utf8'))===text))).every(Boolean);
    evidence.cases.push(result);await persist();console.log(JSON.stringify({nodeId:input.nodeId,status:run.status,ms:result.wallMs,workers:run.parallel?.jobs?.length||1,assertions:result.assertions}));
  }));
  evidence.finishedAt=new Date().toISOString();process.exitCode=evidence.cases.every(c=>Object.values(c.assertions).every(Boolean))?0:1;
}catch(error){evidence.failure=error.message;process.exitCode=1;}
finally{await persist();child?.kill('SIGTERM');if(closed)await closed;console.log(JSON.stringify({evidence:evidenceFile,failure:evidence.failure}));}

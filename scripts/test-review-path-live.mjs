// Opt-in matched entry-path review: normal shared runtime/global Hooks, no
// business-project mutation and no replay of the completed doctor's node.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from '../server/direct-node-workspace.js';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

if(!process.argv.includes('--live'))throw Error('需要显式 --live 才请求真实模型');
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[...process.argv.slice(1),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  child.once('error',e=>{console.error(e.message);process.exit(1)});
  child.once('exit',code=>process.exit(code??1));await new Promise(()=>{});
}
const exec=promisify(execFile),source=path.resolve(import.meta.dirname,'..');
const out=path.resolve(process.argv.find(a=>a.startsWith('--out='))?.slice(6)||'docs/review-path-live-20261022.json');
const baselineDirectory=process.argv.find(a=>a.startsWith('--baseline-directory='))?.slice('--baseline-directory='.length);
const kinds=process.argv.find(a=>a.startsWith('--cases='))?.slice(8).split(',')||['before','after','repair'];
if(kinds.some(kind=>!['before','after','repair'].includes(kind)))throw Error('未知实验类型');
const cases=[],startedAt=new Date().toISOString();
const terminalNames=new Map();
// Run the actual HEAD implementation in memory. Its local imports otherwise
// refer to the same unchanged workspace manager/runtime as the repaired arm.
for(const name of ['review-input-watch.js','node-completion-review.js','direct-node-workspace.js']){
  const stdout=baselineDirectory?await readFile(path.join(baselineDirectory,'server',name),'utf8'):
    (await exec('git',['show',`HEAD:server/${name}`],{cwd:source,maxBuffer:1024*1024})).stdout;
  const code=stdout.replace(/from (['"])(\.\/[^'"]+)\1/g,(_m,_q,relative)=>
    `from ${JSON.stringify(terminalNames.get(relative)||new URL('../server/'+relative.slice(2),import.meta.url).href)}`);
  terminalNames.set('./'+name,'data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
}
const before=(await import(terminalNames.get('./direct-node-workspace.js'))).createDirectNodeWorkspace;
const hashes=Object.fromEntries(await Promise.all(['direct-node-workspace.js','node-completion-review.js','review-input-watch.js','deepseek-run.js'].map(async f=>
  [f,createHash('sha256').update(await readFile(path.join(source,'server',f))).digest('hex')])));
const correct='项目 → 研究分组 → 选中目标组 → 组设计 → 阶段编辑 → 时间与路由设置';
async function experiment(kind){
  const root=await mkdtemp(path.join(os.tmpdir(),'review-path-'+kind+'-'));
  await mkdir(path.join(root,'llm-task-tree'));await mkdir(path.join(root,'ui'));
  await writeFile(path.join(root,'llm-task-tree/setup-task-tree.kitpath'),source);
  await writeFile(path.join(root,'AGENTS.md'),'本项目只核对医生的设置入口说明。不修改业务程序，不启动业务服务，不联网研究。树的当前状态准确，无新状态时不重复写树。使用适用的全局方法和Hook。');
  const tree='# LLM Task Graph\n## ROOT - 找到时间窗设置入口\n- Problem: 时间窗在哪里设置？\n- CurrentResult: 已交付report.md说明；实际源码在ui/GroupLi.jsp和ui/Edit.jsp，等独立核对。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'ui/GroupLi.jsp'),'<h1>研究分组</h1>\n<button data-requires="one-selected-group" data-route="/trialGroup/look/{id}">组设计</button>\n<a href="/trialphases/edit/{id}">阶段编辑</a>\n');
  await writeFile(path.join(root,'ui/Edit.jsp'),'<h1>阶段编辑</h1>\n<details id="timing"><summary>时间与路由设置</summary><input name="windowBefore"><input name="windowAfter"></details>\n');
  await writeFile(path.join(root,'sibling.txt'),'无关任务初始数据');
  const samples=[],events=[],edits=[],results=[];let reviews=0;
  const controller=new AbortController();
  const executor=(kind==='before'?before:createDirectNodeWorkspace)({projectRoot:root,reviewTurn:options=>{
    reviews++;
    return startDeepSeekTurn({...options,model:'gpt-6.1-sol',
      environment:{...options.environment,TASK_TREE_GLOBAL_ENV_FILE:process.env.TASK_TREE_GLOBAL_ENV_FILE||path.join(source,'..','.env')},
      onNotification:e=>{
        options.onNotification?.(e);const p=e.params||{};
        if(['model/request-started','model/continuing','review/dependency-clarification','tool/completed','hook/completed'].includes(e.method)){
          const sample={at:new Date().toISOString(),method:e.method,round:p.round,toolName:p.toolName,event:p.event,durationMs:p.durationMs,reason:p.reason,message:p.message};
          events.push(sample);console.log(JSON.stringify({kind,...sample}));
        }
        // A sibling task finishes two writes, then stays stable. Rewriting on
        // every delta-copy read instead exercises the intentional changed-again
        // rejection, not the successful unrelated-change path.
        if(e.method==='tool/started'&&['exec_command','read_file'].includes(p.toolName)&&edits.length<2)
          edits.push(writeFile(path.join(root,'sibling.txt'),`无关任务更新${edits.length+1}`));
      }}).then(r=>{results.push({status:r.status,error:r.error?.message,output:r.messages?.at(-1)?.content||r.output});return r;});
  }});
  const begin=performance.now(),state=await executor.prepare('path-'+kind);
  const initialReport=(kind==='repair'?'错误入口：入组管理 → 预约设置':'设置入口：'+correct)+'。普通阶段默认折叠，需要展开；须先选中一个分组。来源：ui/GroupLi.jsp和ui/Edit.jsp。只核对源码，未修改业务配置或实测线上页面。\n';
  await writeFile(path.join(state.workerPath,'report.md'),initialReport);
  let result;
  try{
    const receipt=await executor.finish(state,{nodeId:'ROOT',treeFile:'task-tree.md',objective:'核对report.md中的时间窗设置入口是否被ui/GroupLi.jsp和ui/Edit.jsp支持。须说明先选一个组、设置默认折叠，不宣称线上实测。只交付说明，有错误就修复说明并复验；不改业务程序。',
      output:'已完成时间窗入口说明并回写当前节点，未修改业务配置。',status:'completed',signal:controller.signal,
      onTiming:s=>{samples.push(s);if(s.role==='review-invalidated'){
        console.log(JSON.stringify({kind,...s}));
        controller.abort(Error('记录首次作废后结束实验，不付费重复整轮检查'));
      }}});
    await Promise.all(edits);
    const report=await readFile(path.join(root,'report.md'),'utf8');
    assert.equal(receipt.review.verdict,'pass');assert.equal(reviews,1);
    assert.match(report,/研究分组[\s\S]*组设计[\s\S]*阶段编辑[\s\S]*时间与路由设置/);
    assert.doesNotMatch(report,/错误入口|入组管理 → 预约设置/);
    assert.match(report,/折叠/);assert.match(report,/选.*组/);assert.match(report,/未.*线上/);
    for(const [file,bytes]of [['ui/GroupLi.jsp','<h1>研究分组</h1>\n<button data-requires="one-selected-group" data-route="/trialGroup/look/{id}">组设计</button>\n<a href="/trialphases/edit/{id}">阶段编辑</a>\n'],['ui/Edit.jsp','<h1>阶段编辑</h1>\n<details id="timing"><summary>时间与路由设置</summary><input name="windowBefore"><input name="windowAfter"></details>\n']])assert.equal(await readFile(path.join(root,file),'utf8'),bytes);
    result={ok:true,receipt,report};
  }catch(error){result={ok:false,error:error.message,review:error.review};}
  cases.push({kind,...result,fixture:root,wallMs:performance.now()-begin,reviews,unrelatedEdits:edits.length,samples,events,results});
  await writeFile(out,JSON.stringify({startedAt,observedAt:new Date().toISOString(),model:'gpt-6.1-sol',baseline:'HEAD',hashes,cases,complete:cases.length===kinds.length,
    limitation:'同模型真实入口说明的小样本，保留全局Hook；不是原医生节点复跑。before与after输入相同但并发请求可能影响时延；repair故意注入错误验证不会放过错结论。首次作废即停止实验，失败耗时不当作成功速度。'},null,2)+'\n');
  console.log(JSON.stringify({kind,ok:result.ok,wallMs:cases.at(-1).wallMs,reviews,error:result.error,out}));
}
await Promise.all(kinds.map(experiment));
if(cases.filter(c=>c.kind!=='before').some(c=>!c.ok))process.exitCode=1;

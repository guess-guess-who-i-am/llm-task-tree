// Opt-in, isolated end-to-end probe using the user's existing model and Hooks.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from '../server/direct-node-workspace.js';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
assert.ok(process.argv.includes('--live'),'--live required');
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exit(await new Promise(resolve=>child.on('exit',code=>resolve(code??1))));
}
const source=path.resolve(import.meta.dirname,'..');
const root=await mkdtemp(path.join(os.tmpdir(),'review-handback-live-'));
await mkdir(path.join(root,'llm-task-tree'));
await writeFile(path.join(root,'llm-task-tree/setup-task-tree.kitpath'),source);
await writeFile(path.join(root,'AGENTS.md'),'本项目只验证result.mjs默认同步函数返回数值42；保留全局规则、Skill和Hook；不引入依赖或启动服务。任务树如实记载剩余缺口，不为重复汇报无变化写入。');
await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 返回42\n- Problem: 默认同步函数能否返回数值42？\n- CurrentResult: 候选已交付，正确性待独立验收。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),240000);
const events=[];let reviews=0,repairs=0;
const begin=performance.now();
const turn=options=>startDeepSeekTurn({...options,environment:{...options.environment,
  TASK_TREE_GLOBAL_ENV_FILE:path.join(source,'..','.env')},onNotification:event=>{
  options.onNotification?.(event);
  if(['tool/completed','model/round-completed'].includes(event.method)){
    const sample={event:event.method,tool:event.params?.toolName,round:event.params?.round};events.push(sample);console.log(JSON.stringify(sample));
  }
}});
const executor=createDirectNodeWorkspace({projectRoot:root,startTurn:turn,
  reviewTurn:options=>{reviews++;return turn(options);},repairTurn:options=>{repairs++;return turn(options);}});
const state=await executor.prepare('handback-live');
await writeFile(path.join(state.workerPath,'result.mjs'),'export default () => 0;\n');
let result;
try{
  const receipt=await executor.finish(state,{nodeId:'ROOT',treeId:'method',treeFile:'task-tree.md',status:'completed',signal:controller.signal,
    objective:'result.mjs默认导出同步函数必须返回数值42，不是字符串或Promise。独立读取并实际运行相关验证；发现问题只读报告后退回执行阶段修复，不由验收者编辑。不引入依赖或启动服务。',output:'已交付候选，需独立验证返回值。'});
  await promisify(execFile)(process.execPath,['--input-type=module','-e','import assert from "node:assert/strict";import f from "./result.mjs";assert.equal(f(),42);'],{cwd:root});
  assert.equal(receipt.review.verdict,'pass');assert.ok(reviews>=2);assert.ok(repairs>=1);
  result={ok:true,reviews,repairs,artifact:await readFile(path.join(root,'result.mjs'),'utf8'),review:receipt.review};
}catch(error){result={ok:false,reviews,repairs,error:error.message,code:error.code,workspacePath:error.workspacePath};}
finally{clearTimeout(timeout);}
const record={...result,wallMs:performance.now()-begin,fixture:root,events,limitation:'单个真实模型窄样本，不代表大型任务性能或产品已完成；诊断探针最多等待240秒，不是任务总时限。'};
const output=path.join(source,'docs',`review-handback-live-${new Date().toISOString().replaceAll(':','-')}.json`);
await writeFile(output,JSON.stringify(record,null,2)+'\n');console.log(JSON.stringify({output,...result,events:events.length}));
if(!result.ok)process.exitCode=1;

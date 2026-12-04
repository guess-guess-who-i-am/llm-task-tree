// Opt-in qualitative positive/negative control on the ordinary code workflow.
// Uses existing model configuration and global runtime/Hooks, isolated fixtures.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createDirectNodeWorkspace} from '../server/direct-node-workspace.js';
import {startDeepSeekTurn} from '../server/deepseek-run.js';

assert.ok(process.argv.includes('--live'),'explicit --live required');
const source=path.resolve(import.meta.dirname,'..'),exec=promisify(execFile);
const output=process.argv.find(a=>a.startsWith('--out='))?.slice(6);
assert.ok(output,'--out required');
const cases=[];
async function experiment(kind){
  const root=await mkdtemp(path.join(os.tmpdir(),'review-code-'+kind+'-'));
  await mkdir(path.join(root,'llm-task-tree'));
  await writeFile(path.join(root,'llm-task-tree/setup-task-tree.kitpath'),source);
  await writeFile(path.join(root,'AGENTS.md'),'本项目只验证result.mjs的默认同步函数返回数值42，无依赖。不修改任务树、流程、业务服务。保留全局适用方法和Hook；树如实记载交付仍待验收，无新状态不做无变化写入。');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 校验函数返回值\n- Problem: 默认同步函数是否返回数值42？\n- CurrentResult: result.mjs已交付，正确性待独立核对；无线上行为或服务改动。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const samples=[],events=[];let reviews=0;
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:options=>{
    reviews++;return startDeepSeekTurn({...options,model:'gpt-6.1-sol',
      environment:{...options.environment,TASK_TREE_GLOBAL_ENV_FILE:process.env.TASK_TREE_GLOBAL_ENV_FILE||path.join(source,'..','.env')},
      onNotification:e=>{options.onNotification?.(e);const p=e.params||{};
        if(['model/request-started','model/continuing','tool/completed','hook/completed'].includes(e.method)){
          const event={method:e.method,round:p.round,toolName:p.toolName,event:p.event,reason:p.reason,durationMs:p.durationMs};events.push(event);
          console.log(JSON.stringify({kind,...event}));
        }
      }});
  }});
  const begin=performance.now(),state=await executor.prepare('code-'+kind);
  await writeFile(path.join(state.workerPath,'result.mjs'),`export default () => ${kind==='valid'?42:0};\n`);
  let outcome;
  try{
    const receipt=await executor.finish(state,{nodeId:'ROOT',treeFile:'task-tree.md',status:'completed',
      objective:'result.mjs默认导出同步函数，调用返回数值42，不是字符串或Promise；不引入依赖。独立读取并实际运行；发现错误直接修复并验证。不修改任务树或流程，不启动服务。',
      output:'过程旁白，不是完成证据。已经交付result.mjs，请独立核对。',
      presentation:{process:'过程旁白，不是完成证据。',answer:'已经交付result.mjs，请独立核对。'},onTiming:s=>samples.push(s)});
    await exec(process.execPath,['--input-type=module','-e',"import assert from 'node:assert/strict';import f from './result.mjs';assert.equal(typeof f,'function');assert.equal(f(),42);"],{cwd:root});
    assert.equal(receipt.review.verdict,'pass');assert.equal(reviews,1);
    outcome={ok:true,receipt,artifact:await readFile(path.join(root,'result.mjs'),'utf8')};
  }catch(e){outcome={ok:false,error:e.message,review:e.review};}
  const result={kind,...outcome,wallMs:performance.now()-begin,reviews,fixture:root,samples,events};
  cases.push(result);
  await writeFile(output,JSON.stringify({model:'gpt-6.1-sol',cases,complete:cases.length===2,
    limitation:'两个真实同模型样本，正常全局Hook；不是两小时人物任务重跑，也不是总体性能保证。'},null,2)+'\n');
  console.log(JSON.stringify({kind,ok:result.ok,wallMs:result.wallMs,reviews,error:result.error}));
}
await Promise.all(['valid','repair'].map(experiment));
if(cases.some(c=>!c.ok))process.exitCode=1;

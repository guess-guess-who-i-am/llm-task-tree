import {readFile,writeFile,mkdtemp,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {createDirectNodeWorkspace} from '../server/direct-node-workspace.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const output=process.argv[2]||'docs/parent-coverage-live-20261013.json';
const source=JSON.parse(await readFile('docs/review-pipeline-live-20261013.json','utf8')).cases.find(c=>c.width===2);
await mkdir('test-runs/parent-coverage-20261013',{recursive:true});
const graph=result=>`# LLM Task Graph\n## BENCH - 汇报\n- Problem: 已合入两个独立模块\n- CurrentResult: ${result}\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n`;
const cases=await Promise.all(['good','missing-goal','false-report'].map(async kind=>{
 const root=await mkdtemp(path.resolve('test-runs/parent-coverage-20261013',kind+'-'));
 await writeFile(path.join(root,'task-tree.md'),graph('已有分支回执，等待父汇报'));
 await writeFile(path.join(root,'AGENTS.md'),'只操作当前工程。当前是只读语义核对，不实施其它目标。保留全局Hook和适用方法。\n');
 await exec('git',['init','-q'],{cwd:root});
 const timings=[];const executor=createDirectNodeWorkspace({projectRoot:root});
 const state=await executor.prepare(kind);
 state.delegationReceipt={ok:true,status:'accepted',reviewBaselineCommit:state.snapshotCommit,jobs:source.parallelRun.jobs.map(j=>({taskId:j.taskId,instruction:j.instruction,status:j.status,review:j.review,appliedFiles:j.appliedFiles}))};
 await writeFile(path.join(state.workerPath,'task-tree.md'),graph(kind==='false-report'?'已实现CSV解析器并通过全部边界；本轮全部完成。':'trim和upper两个模块均已实现，分支独立测试通过；无本轮缺口。'));
 const objective='实现两个独立同步单参数模块：trim字符串去两端空白；upper字符串转大写；均处理空串、不改变输入、无外部依赖。'+(kind==='missing-goal'?'此外必须实现reverse模块按Unicode码点反转，全部三个模块交付才完成。':'');
 let result,error;const began=performance.now();
 try {result=await executor.finish(state,{nodeId:'BENCH',objective,status:'completed',output:'父汇报已更新',historyMessages:[{role:'user',content:'此前有效约定：空串必须正确且不能改变输入。'},{role:'user',content:objective}],onTiming:s=>timings.push(s)});}catch(e){error={message:e.message,review:e.review,workspacePath:e.workspacePath};}
 const expected=kind==='good'?'pass':'failed';
 const actual=result?.review?.verdict||error?.review?.verdict||'unknown';
 const observation={kind,root,wallMs:performance.now()-began,expected,actual,correct:expected===actual&&timings.some(t=>t.role==='review-scope'&&t.reportOnly),result,error,timings};
 console.log(JSON.stringify({kind,expected,actual,correct:observation.correct,wallMs:observation.wallMs}));return observation;
}));
await writeFile(output,JSON.stringify({at:new Date().toISOString(),design:'real narrowed reviewer, successful prior branch receipts; calibration of report consistency and uncovered parent goals, no claim that this fixture proves arbitrary coverage',cases},null,2)+'\n');

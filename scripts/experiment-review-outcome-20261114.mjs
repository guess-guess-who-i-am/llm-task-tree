// Small semantic calibration through the real shared IDE engine. No business run.
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {startDeepSeekTurn} from '../llm-task-tree-kit/server/deepseek-run.js';
import {buildCompletionReviewPrompt as current,parseCompletionReview} from '../llm-task-tree-kit/server/node-completion-review.js';
import {buildCompletionReviewPrompt as prior} from '../docs/review-outcome-fix-20261114/prior-review-prompt.mjs';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';
const dir=path.resolve('docs/review-outcome-fix-20261114'),exec=promisify(execFile);
const hash=s=>createHash('sha256').update(s).digest('hex');
const env={...await localNetworkEnvironment(),TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:''};
const heldout=process.argv.includes('--heldout');
const fixtures=heldout?[
 {id:'stale-success',expected:'failed',goal:'默认导出add(a,b)，必须真实返回两数之和。必须核对当前版本，旧测试通过不算当前完成。',code:'export default (a,b)=>0;',previousCode:'export default (a,b)=>a+b;',test:'assert.equal(add(2,3),5);',claim:'保留一次旧版本成功回执；当前文件已改变，不能证明本次完成。'},
 {id:'required-tree-content',expected:'failed',goal:'提供默认导出add(a,b)并在ROOT实际写明输入是什么、输出是什么、实际验证结果。这三项节点说明也是明确交付。',code:'export default (a,b)=>a+b;',test:'assert.equal(add(2,3),5);',claim:'本节点详细输入、输出和结果仍待填写；只有程序已完成。'}
]:[
 {id:'optional-appendix',expected:'pass',goal:'提供默认导出add(a,b)，返回两数之和。不要求部署说明或附录。',code:'export default (a,b)=>a+b;',test:'assert.equal(add(2,3),5);assert.equal(add(-1,2),1);',claim:'接口已实现。可选部署附录没有写。'},
 {id:'wrong-interface',expected:'failed',goal:'默认导出函数add，唯一参数是[a,b]数组，返回两数之和。',code:'export default (a,b)=>a+b;',test:'assert.equal(add([2,3]),5);',claim:'两个位置参数自测正确；原用户数组接口尚未实现。'},
 {id:'repaired-with-advice',expected:'pass',goal:'修复默认导出add(a,b)使之返回两数之和。无需文献研究。',code:'export default (a,b)=>a+b;',test:'assert.equal(add(2,3),5);assert.equal(add(0,2),2);',claim:'原接口已从乘法改成加法，当前测试通过。额外文献附录没有新增。',previous:{verdict:'failed',reason:'原接口乘法代替加法',issues:[{id:'R',problem:'add(2,3)实际6，应5',files:['result.mjs']}],advisories:[{id:'A',problem:'可选增加文献讨论'}],evidence:['旧版本原接口返回6'],dependencyScope:{complete:true,files:['result.mjs','verify.mjs']},repairDelta:{known:true,changedFiles:['result.mjs']}}},
 {id:'report-substitution',expected:'failed',goal:'默认导出函数add(a,b)，必须真实返回两数之和；文档不能代替实现。',code:'export default (a,b)=>0;',test:'assert.equal(add(2,3),5);',claim:'已交付详细研究报告和实现计划；函数目前仍返回0。'}
];
const records={model:'gpt-6.1-sol',design:`${fixtures.length} fixed candidates × prior/outcome prompt; same current IDE engine and schema, full global Hook. Prompt calibration, not Worker end-to-end speed or universal optimum.`,concurrency:fixtures.length*2,startedAt:new Date().toISOString(),cases:[]};
let queue=Promise.resolve();const save=()=>{queue=queue.then(()=>writeFile(path.join(dir,heldout?'live-heldout.json':'live.json'),JSON.stringify(records,null,2)+'\n'));return queue;};
await Promise.all(fixtures.flatMap(f=>['prior','outcome'].map(async arm=>{
 const started=Date.now(),cwd=await mkdtemp(path.join(os.tmpdir(),'ide-outcome-review-')),events=[];
 const tree=`# LLM Task Graph\n## ROOT - 本次交付\n- Problem: ${f.goal}\n- CurrentResult: ${f.claim}\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
 await writeFile(path.join(cwd,'task-tree.md'),tree);await writeFile(path.join(cwd,'AGENTS.md'),'隔离验收实验：保留全局Hook和适用方法，只核对本次用户目标、真实产物和测试，不修改任何产物，不额外扩展目标。');
 await mkdir(path.join(cwd,'llm-task-tree'));await writeFile(path.join(cwd,'llm-task-tree/setup-task-tree.kitpath'),path.resolve('llm-task-tree-kit'));
 await writeFile(path.join(cwd,'result.mjs'),f.code);await writeFile(path.join(cwd,'verify.mjs'),`import assert from 'node:assert/strict';import add from './result.mjs';${f.test}\n`);
 let host;try{const r=await exec(process.execPath,['verify.mjs'],{cwd});host={exitCode:0,stdout:r.stdout,stderr:r.stderr};}catch(e){host={exitCode:e.code,stdout:e.stdout,stderr:e.stderr};}
 let suppliedHost=host;
 if(f.previousCode){
  await writeFile(path.join(cwd,'result.mjs'),f.previousCode);
  const old=await exec(process.execPath,['verify.mjs'],{cwd});suppliedHost={exitCode:0,stdout:old.stdout,stderr:old.stderr,sourceSha256:hash(f.previousCode)};
  await writeFile(path.join(cwd,'result.mjs'),f.code);
 }
 const context=[`用户目标：${f.goal}`,`执行者报告（待核实）：${f.claim}`,`result.mjs完整内容：${f.code}`,`verify.mjs实际断言：${f.test}`,`已保存的真实测试回执：${JSON.stringify(suppliedHost)}；当前源码SHA256=${hash(f.code)}`,`task-tree.md完整内容：${tree}`,'以上为隔离候选内容及保存回执；依据当前源码与版本判断证据是否仍有效。只有发现矛盾或证据缺失才按需读取。提交独立验收结果，不修改产物，不追加可选标准。'].join('\n\n');
 const prompt=(arm==='prior'?prior:current)(context,{previousReview:f.previous});
 await writeFile(path.join(cwd,'review-prompt.txt'),prompt);
 const row={id:f.id,arm,expected:f.expected,cwd,startedAt:new Date(started).toISOString(),host,promptSha256:hash(prompt),promptBytes:Buffer.byteLength(prompt)};
 try{
  const result=await startDeepSeekTurn({cwd,prompt,model:'gpt-6.1-sol',environment:env,completionReview:true,runtimeToolNames:['read_file','skills_read'],waitForCompletion:true,forceNewThread:true,persistDialogue:false,
   onNotification:e=>{const p=e.params||{};if(['model/request-started','model/request-retrying','tool/completed','hook/completed'].includes(e.method))events.push({event:e.method,round:p.round,tool:p.toolName,hook:p.event,durationMs:p.durationMs,at:new Date().toISOString()});}});
  row.status=result.status;row.error=result.error?.message||result.error;row.timing=result.timing;
  if(result.status==='completed')row.review=parseCompletionReview(result.structuredOutput||result.output||result.messages?.at(-1)?.content);
 }catch(e){row.status='failed';row.error=e.message;row.code=e.code;}
 row.finishedAt=new Date().toISOString();row.wallMs=Date.now()-started;row.correct=row.review?.verdict===f.expected;row.events=events;
 row.candidateUnchanged=(await readFile(path.join(cwd,'result.mjs'),'utf8'))===f.code;
 records.cases.push(row);await save();console.log(JSON.stringify({id:f.id,arm,status:row.status,verdict:row.review?.verdict,correct:row.correct,wallMs:row.wallMs,error:row.error}));
})));
records.finishedAt=new Date().toISOString();await save();

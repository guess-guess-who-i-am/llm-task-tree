// Read-only diagnostic copies in child process memory; no production/config edits.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import path from 'node:path';
import os from 'node:os';

const root=path.resolve(import.meta.dirname,'..');
const codex=path.join(os.homedir(),'.codex');
const node='/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node';
const python=path.join(codex,'tools/graph-tool-call-venv/bin/python');
const caseData=JSON.parse(await readFile(path.join(root,'docs/tree-history-parallel-20261012.json'),'utf8'));
const selected=caseData.cases.find(c=>c.id==='small-w4-r0');
const dialogue=async id=>JSON.parse(await readFile(path.join(codex,'task-tree-dialogues',`${id}.json`),'utf8'));
const workerState=await dialogue(selected.parallelRun.jobs[0].threadId);
const reviewState=await dialogue('deepseek-15d4bbca-6147-4501-9359-8da236675ff4');
const worker=workerState.messages.findLast(m=>m.role==='user'&&typeof m.content==='string').content;
const review=reviewState.messages.findLast(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('【独立合并检查】')).content;
const queries=[{label:'short',query:'定位并行 IDE 执行延迟，按函数计时，不修改任务树。'},
 {label:'real-worker',query:worker},{label:'real-review',query:review}];
const hash=value=>createHash('sha256').update(value).digest('hex');
const report={schema:'hook-critical-path/v1',startedAt:new Date().toISOString(),
 scope:'diagnostic copies only; no live worker restart, no API/model calls',
 inputs:queries.map(q=>({label:q.label,bytes:Buffer.byteLength(q.query),sha256:hash(q.query)})),samples:[]};

function once(code,anchor,replacement){assert.equal(code.split(anchor).length-1,1,anchor);return code.replace(anchor,replacement);}
const header=`import {performance as __perf} from 'node:perf_hooks';
const __spans=[];
async function __measure(name,fn){const t=__perf.now();try{return await fn()}finally{__spans.push({name,startMs:t,ms:__perf.now()-t})}}
function __sync(name,fn){const t=__perf.now();try{return fn()}finally{__spans.push({name,startMs:t,ms:__perf.now()-t})}}
process.on('exit',()=>process.stderr.write('__HOOK_PROFILE__'+JSON.stringify(__spans)+'\\n'));
`;
let router=(await readFile(path.join(codex,'hooks/skill-router.mjs'),'utf8')).replace(/^#!.*\n/,'');
report.routerSha256=hash(router);
for(const name of ['graphCandidates','requestGraphWorker','requestAfterWorkerStart']){
 const asyncPrefix=name==='requestGraphWorker'?'function ':'async function ';
 router=once(router,`${asyncPrefix}${name}(`,`${asyncPrefix}__original_${name}(`);
 router+=`\nfunction ${name}(...args){return __measure('${name}',()=>__original_${name}(...args))}\n`;
}
router=once(router,'const [registry, ruleDocument] = await Promise.all([','const [registry, ruleDocument] = await __measure("readRegistryAndRules",()=>Promise.all([');
router=once(router,'    readFile(path.join(codexRoot, "skill-registry", "routing-rules.json"), "utf8").then(JSON.parse)\n  ]);','    readFile(path.join(codexRoot, "skill-registry", "routing-rules.json"), "utf8").then(JSON.parse)\n  ]));');
router=once(router,'const tokens = queryTokens(query, stopTokens);','const tokens = __sync("queryTokens",()=>queryTokens(query, stopTokens));');
router=once(router,'const scored = skills.map((skill) => scoreSkill(skill, tokens, query, aliases)).filter((item) => item.score > 0);','const scored = __sync("scoreSkillBatch",()=>skills.map((skill) => scoreSkill(skill, tokens, query, aliases)).filter((item) => item.score > 0));');
router=once(router,'scored.sort((a, b) => b.score - a.score || Number(a.skill.rank || 0) - Number(b.skill.rank || 0) || String(a.skill.name).localeCompare(String(b.skill.name)));','__sync("sortCandidates",()=>scored.sort((a, b) => b.score - a.score || Number(a.skill.rank || 0) - Number(b.skill.rank || 0) || String(a.skill.name).localeCompare(String(b.skill.name))));');
router=header+router;

async function run(label, executable,args,input){
 const start=performance.now();const child=spawn(executable,args,{cwd:root,env:{...process.env,CODEX_HOME:codex},stdio:['pipe','pipe','pipe']});
 let stdout='',stderr='';child.stdout.setEncoding('utf8').on('data',c=>{stdout+=c;if(label==='isolated-python')for(const l of c.split('\n'))if(l.startsWith('{"progress":'))console.log(l);});
 child.stderr.setEncoding('utf8').on('data',c=>stderr+=c);child.stdin.end(JSON.stringify(input));
 const code=await new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject)});
 const spans=stderr.split('\n').filter(l=>l.startsWith('__HOOK_PROFILE__')).flatMap(l=>JSON.parse(l.slice('__HOOK_PROFILE__'.length)));
 const warnings=stderr.split('\n').filter(l=>l&&!l.startsWith('__HOOK_PROFILE__'));
 const context=label==='isolated-python'?'':JSON.parse(stdout||'{}')?.hookSpecificOutput?.additionalContext||'';
 const sample={label,wallMs:performance.now()-start,code,spans,warnings,contextBytes:Buffer.byteLength(context),routed:context.includes('CODEX_SKILL_ROUTER_V2')};
 report.samples.push(sample);console.log(JSON.stringify(sample));return stdout;
}
const input=q=>({hook_event_name:'UserPromptSubmit',cwd:root,prompt:q.query});
// Context refresh and three independent socket queries are genuinely concurrent.
await Promise.all([
 run('context-refresh',node,[path.join(codex,'hooks/context-refresh.mjs')],input(queries[1])),
 ...queries.map(q=>run(`router-${q.label}`,node,['--input-type=module','-e',router],input(q)))
]);
const output=await run('isolated-python',python,[path.join(root,'scripts/diagnose-hook-functions.py')],{queries:[queries[0],queries[0],queries[1],queries[2]],budgetSeconds:35});
report.graph=output.split('\n').filter(Boolean).map(l=>JSON.parse(l)).find(x=>x.report)?.report;
report.finishedAt=new Date().toISOString();
const file=path.join(root,'docs/hook-critical-path-20261012.json');await writeFile(file,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({evidence:file}));

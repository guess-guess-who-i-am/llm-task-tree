import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const root=path.resolve(import.meta.dirname,'..'),codex=path.join(os.homedir(),'.codex');
const data=JSON.parse(await readFile(path.join(root,'docs/tree-history-parallel-20261012.json'),'utf8'));
const row=data.cases.find(c=>c.id==='small-w4-r0');
const state=async id=>JSON.parse(await readFile(path.join(codex,'task-tree-dialogues',`${id}.json`),'utf8'));
const w=await state(row.parallelRun.jobs[0].threadId),r=await state('deepseek-15d4bbca-6147-4501-9359-8da236675ff4');
const prompts=[w.messages.findLast(m=>m.role==='user'&&typeof m.content==='string').content,r.messages.findLast(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('【独立合并检查】')).content];
const generation=Date.now();
async function hook(prompt,label){
 const start=performance.now();let out='',err='';
 const child=spawn(process.execPath,[path.join(codex,'hooks/hook-dispatch.mjs')],{env:{...process.env,CODEX_HOME:codex},stdio:['pipe','pipe','pipe']});
 child.stdout.setEncoding('utf8').on('data',c=>out+=c);child.stderr.setEncoding('utf8').on('data',c=>err+=c);
 child.stdin.end(JSON.stringify({hook_event_name:'UserPromptSubmit',cwd:root,prompt}));
 const code=await new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject)});
 const context=JSON.parse(out).hookSpecificOutput?.additionalContext||'';
 assert.equal(code,0);assert.equal(err,'');if(label!=='startup')assert(context.includes('CODEX_SKILL_ROUTER_V2'));assert(context.includes('ADAPTIVE_TOOL_SCHEDULING_CONTRACT_V4'));
 return {label,wallMs:performance.now()-start,queryBytes:Buffer.byteLength(prompt),sha256:createHash('sha256').update(prompt).digest('hex'),routed:context.includes('CODEX_SKILL_ROUTER_V2'),contextBytes:Buffer.byteLength(context)};
}
// One startup query warms the new version; startup time is reported, not hidden.
const startup=await hook(`启动已更新检索服务，定位IDE延迟，保留完整方法 ${generation}`,'startup');
const start=performance.now();
const samples=await Promise.all(Array.from({length:4},(_,i)=>hook(prompts[i%2]+`\n独立性能验证请求 ${generation}-${i}`,(i%2?'review':'worker')+'-'+i)));
const report={date:new Date().toISOString(),startup,waveMs:performance.now()-start,samples,scope:'installed full dispatcher; four distinct uncached complete real prompts; no API/model calls'};
await writeFile(path.join(root,process.argv.includes('--steady')?'docs/hook-acceleration-live-steady-20261012.json':'docs/hook-acceleration-live-20261012.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));

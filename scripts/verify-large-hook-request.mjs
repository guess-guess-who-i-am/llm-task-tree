// Replays a saved task through the actual IDE Hook boundary; no model turn,
// project mutation, automatic task resume, or prompt-content logging occurs.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentRuntime} from '../llm-task-tree-kit/server/agent-runtime.js';
import {readStoredRun} from '../llm-task-tree-kit/server/shared-context-storage.js';
import {buildWorkerPrompt} from '../llm-task-tree-kit/server/codex-coordinator.js';
import {stageDependencyInventories} from '../llm-task-tree-kit/server/worker-delivery-context.js';

const args=process.argv.slice(2);
const option=name=>{assert.ok(args.includes(name),`${name} is required`);return args[args.indexOf(name)+1];};
const run=await readStoredRun(option('--run-file'));
const job=run.jobs.find(job=>job.taskId===option('--task-id'));
assert.ok(job,'saved task not found');
const output=option('--output');
const temporary=await mkdtemp(path.join(os.tmpdir(),'worker-hook-inventory-'));
job.dependencyInventories=await stageDependencyInventories(temporary,run,job);
const prompt=buildWorkerPrompt(job,'',run.jobs,run);
// The saved failure is now projected by the current handoff implementation.
// Protocol framing itself has separate synthetic >1 MiB socket regressions.
const runtime=await createAgentRuntime({cwd:process.cwd(),
  treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
const started=Date.now();
try {
  const result=await runtime.hooks('UserPromptSubmit',{prompt,session_id:`large-hook-verification-${randomUUID()}`});
  assert.equal(result.blocked,false);
  assert.ok(result.reports.length,'the Hook must actually run');
  assert.ok(result.reports.every(report=>report.ok),'all configured hooks must succeed');
  assert.ok(result.context.includes('CODEX_SKILL_ROUTER_V2'),'routing must run rather than silently skip');
  const record={ok:true,runId:run.id,taskId:job.taskId,observedAt:new Date().toISOString(),
    durationMs:Date.now()-started,promptBytes:Buffer.byteLength(prompt),aboveFormerLimit:Buffer.byteLength(prompt)>256*1024,
    promptSha256:createHash('sha256').update(prompt).digest('hex'),routed:true,
    contextBytes:Buffer.byteLength(result.context),modelRequests:0,
    reports:result.reports.map(({event,ok,blocked,durationMs})=>({event,ok,blocked,durationMs}))};
  await writeFile(output,JSON.stringify(record,null,2)+'\n');console.log(JSON.stringify(record));
} finally {await runtime.close();await rm(temporary,{recursive:true,force:true});}

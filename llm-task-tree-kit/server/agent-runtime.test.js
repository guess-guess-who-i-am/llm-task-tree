import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgentRuntime } from './agent-runtime.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {codexExecutable} from './global-mcp.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('runtime shares only identical managed global/project instruction blocks without losing source-specific rules',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-shared-instructions-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const codexHome=path.join(root,'.codex');await mkdir(codexHome);
 const block='<!-- ai-engineering-governance-template:begin -->\nSHARED_MANAGED_RULE\n<!-- ai-engineering-governance-template:end -->';
 await writeFile(path.join(codexHome,'AGENTS.md'),block+'\nGLOBAL_ONLY_RULE');
 await writeFile(path.join(root,'AGENTS.md'),block+'\nPROJECT_ONLY_RULE');
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(()=>runtime.close());
 assert.equal(runtime.systemPrompt.split('SHARED_MANAGED_RULE').length-1,1);
 assert.match(runtime.systemPrompt,/GLOBAL_ONLY_RULE/);assert.match(runtime.systemPrompt,/PROJECT_ONLY_RULE/);
 const info=await runtime.call('runtime_info',{});
 assert.equal(info.contextProjection.duplicateInstructionBlocks,1);assert.ok(info.contextProjection.savedInstructionBytes>0);
 assert.ok(info.python.status==='available'||info.python.status==='unavailable');
});

test('skills_list uses semantic recommendations for natural problems and direct lookup for exact installed names',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-semantic-skill-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const codexHome=path.join(root,'.codex');await mkdir(path.join(codexHome,'hooks'),{recursive:true});
 await writeFile(path.join(codexHome,'hooks/skill-router.mjs'),`let raw='';for await(const c of process.stdin)raw+=c;const i=JSON.parse(raw);console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'- existing-method [Skill]\\n  Read: /registered/SKILL.md\\nquery:'+i.prompt}}));`);
 const local=path.join(root,'llm-task-tree/skills/existing-method');await mkdir(local,{recursive:true});
 await writeFile(path.join(local,'SKILL.md'),'---\nname: existing-method\ndescription: 进程退出排查\n---\n实际方法');
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(()=>runtime.close());
 const result=await runtime.call('skills_list',{query:'工具挂起，查进程退出与输出管道的关系'});
 assert.equal(result.discovery.status,'completed');assert.match(result.recommendations,/existing-method/);assert.match(result.recommendations,/输出管道/);
 const exact=await runtime.call('skills_list',{query:'existing-method'});assert.equal(exact.skills.length,1);assert.equal(exact.discovery,undefined);
 assert.match((await runtime.call('skills_read',{name:exact.skills[0].path})).content,/实际方法/);
});

test('command event waiting is a real runtime capability with host-only guidance wakeup',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-command-event-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>runtime.close());
  const control=runtime.tools.find(tool=>tool.function.name==='command_session');
  assert.ok(control.function.parameters.properties.action.enum.includes('wait'));
  assert.equal(control.function.parameters.properties.untilExit.type,'boolean');
  assert.equal(typeof runtime.interruptCommandWaits,'function');
  const first=await runtime.call('exec_command',{command:`"${process.execPath}" -e 'setInterval(()=>{},1000)'`,yieldMs:0});
  const pending=runtime.call('command_session',{sessionId:first.sessionId,action:'wait',untilExit:true});
  runtime.interruptCommandWaits();
  const receipt=await pending;
  assert.equal(receipt.wakeReason,'guidance');assert.equal(receipt.cancelled,false);assert.equal(receipt.running,true);
  assert.equal(runtime.tools.some(tool=>tool.function.name==='interrupt_command_waits'),false,'only the host wakes on real guidance');
});

test('native Hook batching instructions map to actual compatible tools with a callable one-shot',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-batch-adapter-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>runtime.close());
  assert.match(runtime.systemPrompt,/functions\.exec.*tool_calls/s,'native envelope names need an explicit host mapping');
  const example=runtime.systemPrompt.match(/\[HOST_BATCH_EXAMPLE\]\n([^\n]+)/)?.[1];
  assert.ok(example,'provide one concrete batch, not only permission to batch');
  const calls=JSON.parse(example).tool_calls;
  assert.equal(calls.length,2);
  for(const call of calls){
    const schema=runtime.tools.find(tool=>tool.function.name===call.function.name);
    assert.ok(schema,'the example must only name an actually exposed tool');
    const args=JSON.parse(call.function.arguments);
    for(const key of schema.function.parameters.required)assert.ok(key in args);
    assert.equal(call.function.name,'exec_command','demonstrate the observed serial-test failure, not only reads');
    assert.equal(args.parallel,true);
  }
  assert.match(runtime.systemPrompt,/独立测试.*串行 for/);
  assert.match(runtime.systemPrompt,/主动.*同一轮/);
  assert.match(runtime.systemPrompt,/依赖.*顺序/);
});

test('installed skills accept workspace-relative and home-relative paths without discovery retries',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-skill-path-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=path.join(root,'project'),codexHome=path.join(root,'.codex');
  const relative='llm-task-tree/skills/demo/SKILL.md',homeRelative='.codex/skills/personal/SKILL.md';
  await mkdir(path.dirname(path.join(cwd,relative)),{recursive:true});
  await mkdir(path.dirname(path.join(root,homeRelative)),{recursive:true});
  await writeFile(path.join(cwd,relative),'---\nname: demo\n---\n完整项目方法');
  await writeFile(path.join(root,homeRelative),'---\nname: personal\n---\n完整全局方法');
  await writeFile(path.join(cwd,'SKILL.md'),'unregistered');
  const runtime=await createAgentRuntime({cwd,codexHome,homeDir:root,
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>runtime.close());
  assert.equal((await runtime.call('skills_read',{name:relative})).content,'---\nname: demo\n---\n完整项目方法');
  assert.equal((await runtime.call('skills_read',{name:'./'+relative})).path,path.join(cwd,relative));
  assert.equal((await runtime.call('skills_read',{name:'~/'+homeRelative})).content,'---\nname: personal\n---\n完整全局方法');
  await assert.rejects(runtime.call('skills_read',{name:'./SKILL.md'}),/installed|登记/);
});

test('caller PATH survives runtime setup and is shared by commands, Hooks and the tree bridge',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-command-path-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const codexHome=path.join(root,'.codex'),bin=path.join(root,'tools');
  await mkdir(codexHome);await mkdir(bin);
  const command=`"${process.execPath}" -e 'console.log(process.env.PATH)'`;
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',
    command:`"${process.execPath}" -e 'console.log(JSON.stringify({additionalContext:process.env.PATH}))'`}]}]}}));
  let bridgePath;
  const runtime=await createAgentRuntime({cwd:root,codexHome,homeDir:root,environment:{PATH:bin},
    treeBridgeFactory:async({environment})=>{bridgePath=environment.PATH;return {tools:[],instructions:'',close:async()=>{}};}});
  t.after(()=>runtime.close());
  const result=await runtime.call('exec_command',{command});
  assert.equal(result.ok,true);
  const paths=result.stdout.trim().split(path.delimiter);
  assert.ok(paths.includes(bin),'caller-provided command directories must not be discarded');
  assert.equal(paths[0],path.dirname(process.execPath));
  assert.equal(new Set(paths).size,paths.length,'do not accumulate duplicate PATH entries');
  assert.equal(bridgePath,result.stdout.trim());
  assert.equal((await runtime.hooks('UserPromptSubmit')).context,result.stdout.trim());
});

test('an explicitly selected Codex CLI is discoverable by child commands on a minimal PATH',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-codex-path-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const bin=path.join(root,'codex-bin'),shadow=path.join(root,'shadow-bin');await mkdir(bin);await mkdir(shadow);
  await writeFile(path.join(shadow,'codex'),'#!/bin/sh\nprintf \"wrong-codex\\n\"\n',{mode:0o755});
  const executable=path.join(bin,'codex');const native=codexExecutable(process.env);await writeFile(executable,`#!/bin/sh\nif [ \"$1\" = app-server ]; then exec '${native.replaceAll("'","'\\''")}' \"$@\"; fi\nprintf \"fixture-codex\\n\"\n`,{mode:0o755});
  let actualPath;
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
    environment:{PATH:[shadow,'/usr/bin','/bin'].join(path.delimiter),TASK_TREE_CODEX:executable},
    treeBridgeFactory:async({environment})=>{actualPath=environment.PATH;return {tools:[],instructions:'',close:async()=>{}};}});
  t.after(()=>runtime.close());
  assert.ok(actualPath.split(path.delimiter).includes(bin));
  const {stdout}=await promisify(execFile)('codex',[],{env:{...process.env,PATH:actualPath}});
  assert.equal(stdout.trim(),'fixture-codex');
});

test('ordinary IDE runtime exposes the installed Codex CLI as a command, without changing provider',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-native-provider-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let actualPath;
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
    environment:{PATH:'/usr/bin:/bin'},
    treeBridgeFactory:async({environment})=>{actualPath=environment.PATH;return {tools:[],instructions:'',close:async()=>{}};}});
  t.after(()=>runtime.close());
  const bundled='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS';
  const {existsSync}=await import('node:fs');
  if(existsSync(path.join(bundled,'codex')))assert.ok(actualPath.split(path.delimiter).includes(bundled));
});

test('Finder/SSH minimal PATH can run real ripgrep without relying on the Codex shell',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-bundled-rg-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'example.txt'),'可检索内容');
  const moduleUrl=new URL('./agent-runtime.js',import.meta.url).href;
  const code=`import {createAgentRuntime} from ${JSON.stringify(moduleUrl)};
    const r=await createAgentRuntime({cwd:process.cwd(),homeDir:process.cwd(),codexHome:process.cwd()+"/.codex",
      treeBridgeFactory:async()=>({tools:[],instructions:"",close:async()=>{}})});
    try {console.log(JSON.stringify(await r.call("exec_command",{command:"rg --files"})));}finally{await r.close();}`;
  const child=await promisify(execFile)(process.execPath,['--input-type=module','-e',code],{
    cwd:root,env:{...process.env,PATH:process.platform==='win32'?process.env.SystemRoot+'/System32':'/usr/bin:/bin'}});
  const result=JSON.parse(child.stdout);
  assert.equal(result.ok,true,result.stderr);
  assert.match(result.stdout,/example.txt/);
});

test('runtime exposes local review input registration using the isolated worker root',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-review-input-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=path.join(root,'worker'),owner=path.join(root,'owner');
  await mkdir(cwd);await mkdir(owner);
  await mkdir(path.join(cwd,'corpus'));
  await writeFile(path.join(cwd,'corpus/input.json'),'fixture');
  const runtime=await createAgentRuntime({cwd,homeDir:root,codexHome:path.join(root,'.codex'),environment:{TASK_TREE_PROJECT_ROOT:owner},
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>runtime.close());
  assert.ok(runtime.tools.some(tool=>tool.function.name==='task_tree_review_inputs'));
  assert.equal((await runtime.call('task_tree_review_inputs',{action:'register',paths:['corpus']})).ok,true);
  assert.deepEqual((await runtime.call('task_tree_review_inputs',{action:'list'})).paths,['corpus']);
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd,'.task-tree-review-inputs.json'),'utf8')).paths,['corpus']);
  await assert.rejects(readFile(path.join(owner,'.task-tree-review-inputs.json')),{code:'ENOENT'});
});

test('execution runtime exposes real graph rendering while preserving structured reads',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-presentation-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const schema=name=>({type:'function',function:{name,parameters:{type:'object'}}});
  const invoked=[];
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
    treeBridgeFactory:async()=>({tools:['task_tree_focus','task_tree_read','task_tree_render'].map(schema),instructions:'',close:async()=>{},call:async name=>{invoked.push(name);return {ok:true};}})});
  t.after(()=>runtime.close());
  assert.ok(runtime.tools.some(t=>t.function.name==='task_tree_render'));
  assert.ok(runtime.tools.some(t=>t.function.name==='task_tree_read'));
  assert.ok(runtime.tools.some(t=>t.function.name==='view_image'),'real visual tasks remain possible');
  assert.equal((await runtime.call('task_tree_render',{})).ok,true);
  assert.deepEqual(invoked,['task_tree_render'],'rendering uses the actual workspace bridge');
});

test('tools, Hooks and MCP all use the isolated execution root, retaining the owner separately', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-root-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const cwd = path.join(root, 'candidate'), codexHome = path.join(root, 'codex');
  await mkdir(cwd); await mkdir(codexHome);
  const owner = path.join(root, 'owner');
  const script = `"${process.execPath}" -e 'console.log(JSON.stringify({additionalContext:process.env.TASK_TREE_PROJECT_ROOT,owner:process.env.TASK_TREE_OWNER_PROJECT_ROOT}))'`;
  await writeFile(path.join(codexHome, 'hooks.json'), JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:script}]}]}}));
  let bridgeRoot;
  const runtime = await createAgentRuntime({cwd, homeDir:root, codexHome, environment:{TASK_TREE_PROJECT_ROOT:owner},
    treeBridgeFactory:async options => { bridgeRoot = options.environment.TASK_TREE_PROJECT_ROOT; return {tools:[],instructions:'',close:async()=>{}}; }});
  t.after(() => runtime.close());
  assert.equal(bridgeRoot, cwd);
  assert.equal((await runtime.hooks('UserPromptSubmit')).context, cwd);
  const output = JSON.parse((await runtime.call('exec_command',{command:script})).stdout);
  assert.equal(output.additionalContext, cwd);
  assert.equal(output.owner, owner);
});

test('lightweight registry routed external Skills are readable without restoring the full startup catalog', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'external-skill-routing-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=path.join(root,'project'),codexHome=path.join(root,'codex'),external=path.join(root,'external');
  await mkdir(cwd);await mkdir(path.join(codexHome,'skill-registry'),{recursive:true});
  await mkdir(path.join(external,'database'),{recursive:true});
  const file=path.join(external,'database','SKILL.md'),catalog=path.join(external,'catalog.json');
  const content='---\nname: database\ndescription: 数据库优化\n---\n完整方法正文\n'.repeat(1000);
  await writeFile(file,content);
  await writeFile(path.join(codexHome,'skill-registry/skills-index.json'),JSON.stringify({skills:[],externalSkillCount:1}));
  await writeFile(path.join(codexHome,'skill-registry/external-skills-manifest.json'),JSON.stringify({schemaVersion:'graph-tool-call-skills/1',rootPath:external,catalogPath:catalog,externalSkillCount:1}));
  await writeFile(catalog,JSON.stringify({skills:[{name:'database',dir:'database',description:'数据库优化'}]}));
  const runtime=await createAgentRuntime({cwd,codexHome,homeDir:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>runtime.close());
  assert.ok(!runtime.systemPrompt.includes('数据库优化'),'external metadata is not copied into every prompt');
  assert.equal((await runtime.call('skills_read',{name:file})).content,content);
  assert.equal((await runtime.call('skills_read',{name:path.relative(cwd,file)})).content,content,'routed external paths also resolve against the actual workspace');
  const listed=await runtime.call('skills_list',{query:'database'});
  assert.equal(listed.skills.length,1);assert.equal(listed.skills[0].path,file);
  assert.equal((await runtime.call('skills_read',{name:listed.skills[0].id})).content,content);
  const outside=path.join(root,'SKILL.md');await writeFile(outside,'OUTSIDE');
  const {symlink}=await import('node:fs/promises');
  await mkdir(path.join(external,'escape'));await symlink(outside,path.join(external,'escape/SKILL.md'));
  await assert.rejects(runtime.call('skills_read',{name:path.join(external,'escape/SKILL.md')}),/installed|登记|越界/);
  await assert.rejects(runtime.call('skills_read',{name:outside}),/installed|登记|越界/);
  await assert.rejects(runtime.call('skills_read',{name:catalog}),/installed|SKILL.md|登记/);
  const other=path.join(external,'next');await mkdir(other);await writeFile(path.join(other,'SKILL.md'),'新目录正文');
  await writeFile(catalog,JSON.stringify({skills:[{name:'next',dir:'next',description:'下一项'}]}));
  assert.equal((await runtime.call('skills_list',{query:'next'})).skills.find(s=>s.source==='external-library')?.name,'next','catalog changes invalidate the shared lazy cache');
});

test('Stop maintenance classification requires every blocker to emit known structured issue codes',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stop-maintenance-contract-'));
  const project=path.join(root,'project'),codexHome=path.join(root,'codex');
  await mkdir(path.join(project,'.codex'),{recursive:true});await mkdir(codexHome);
  const payloads=[
    {decision:'block',reason:'TREE_NOT_UPDATED'},
    {decision:'block',reason:'维护',taskTreeMaintenance:{schema:'task-tree-maintenance/v1',issues:[{code:'UNKNOWN',message:'未知'}]}},
    {decision:'block',reason:'维护',taskTreeMaintenance:{schema:'task-tree-maintenance/v1',issues:[{code:'TREE_NOT_UPDATED',message:'缺树维护'}]}}
  ];
  const scripts=[];
  for(let i=0;i<payloads.length;i++){
    const script=path.join(root,`hook-${i}.mjs`);scripts.push(script);
    await writeFile(script,`console.log(${JSON.stringify(JSON.stringify(payloads[i]))});`);
  }
  for(const [indices,expected] of [[[0],false],[[1],false],[[2],true],[[2,0],false]]){
    await writeFile(path.join(project,'.codex/hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:indices.map(i=>({type:'command',command:`"${process.execPath}" "${scripts[i]}"`}))}]}}));
    const runtime=await createAgentRuntime({cwd:project,homeDir:root,codexHome,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
    try{const stop=await runtime.hooks('Stop',{});assert.equal(stop.blocked,true);assert.equal(stop.maintenanceOnly,expected);
      if(expected)assert.deepEqual(stop.maintenanceIssues,['TREE_NOT_UPDATED']);
      else if(indices.length===2)assert.ok(stop.nonMaintenanceBlockers.length>0);
    }finally{await runtime.close();}
  }
});

test('shell tools and configured Hooks may run beyond old local command timeouts', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'long-command-'));
  const codexHome=path.join(root,'codex');await mkdir(codexHome);
  const script=`"${process.execPath}" -e 'setTimeout(()=>console.log(JSON.stringify({additionalContext:"长任务完成"})),1200)'`;
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:script,timeout:1}]}]}}));
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome,
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try{
    const [result,hook]=await Promise.all([runtime.call('exec_command',{command:script,timeoutMs:1000}),runtime.hooks('Stop',{})]);
    assert.equal(result.ok,true);assert.equal(result.timedOut,false);assert.match(hook.context,/长任务完成/);
  }finally{await runtime.close();}
});

test('a nonterminating shell yields a controllable session instead of holding the Agent forever', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'command-yield-'));
  const controller=new AbortController();
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),signal:controller.signal,
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{controller.abort();await runtime.close();await rm(root,{recursive:true,force:true});});
  assert.ok(runtime.tools.some(tool=>tool.function.name==='command_session'));
  const command=`"${process.execPath}" -e 'console.log("before-loop");for(;;){}'`;
  const started=performance.now();
  const result=await runtime.call('exec_command',{command,yieldMs:100});
  assert.equal(result.running,true);assert.ok(result.sessionId);assert.equal(result.timedOut,false);
  assert.ok(performance.now()-started<2000,'yield returns control, not a command timeout');
  const polled=await runtime.call('command_session',{sessionId:result.sessionId,action:'poll',waitMs:100});
  assert.equal(polled.running,true);assert.ok(polled.elapsedMs>=result.elapsedMs);
  assert.match(result.stdout+polled.stdout,/before-loop/);
  const stopped=await runtime.call('command_session',{sessionId:result.sessionId,action:'stop'});
  assert.equal(stopped.running,false);assert.equal(stopped.ok,false);assert.equal(stopped.cancelled,true);
  const next=await runtime.call('exec_command',{command:`"${process.execPath}" -e 'console.log("agent-continues")'`});
  assert.equal(next.ok,true);assert.match(next.stdout,/agent-continues/);
});

test('yielding commands retain all output across polls and report the actual exit status',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'command-poll-'));
  const controller=new AbortController();
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),signal:controller.signal,
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{controller.abort();await runtime.close();await rm(root,{recursive:true,force:true});});
  const first=await runtime.call('exec_command',{command:`"${process.execPath}" -e 'process.stdout.write("开始");setTimeout(()=>{process.stderr.write("诊断");process.stdout.write("结束");process.exitCode=7},300)'`,yieldMs:0});
  assert.equal(first.running,true);
  const final=await runtime.call('command_session',{sessionId:first.sessionId,action:'poll',waitMs:1500});
  assert.equal(final.running,false);assert.equal(final.exitCode,7);assert.equal(final.ok,false);
  assert.equal(first.stdout+final.stdout,'开始结束');assert.equal(first.stderr+final.stderr,'诊断');
  const again=await runtime.call('command_session',{sessionId:first.sessionId,action:'poll',waitMs:0});
  assert.equal(again.stdout,'');assert.equal(again.stderr,'');assert.equal(again.exitCode,7);
  await assert.rejects(runtime.call('command_session',{sessionId:'other-session',action:'stop'}),/session|会话/i);
});

test('completed but unread command failures remain pending until their final receipt is observed',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'command-final-receipt-'));
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{await runtime.close();await rm(root,{recursive:true,force:true});});
  const first=await runtime.call('exec_command',{command:`"${process.execPath}" -e 'process.exitCode=9'`,yieldMs:0});
  for(let i=0;i<100&&(await runtime.pendingCommands())[0]?.running;i++)await new Promise(r=>setTimeout(r,20));
  assert.equal(runtime.pendingCommands()[0].running,false);
  assert.equal(runtime.pendingCommands()[0].exitCode,9);
  const final=await runtime.call('command_session',{sessionId:first.sessionId,action:'poll',waitMs:0});
  assert.equal(final.ok,false);assert.equal(final.exitCode,9);
  assert.deepEqual(runtime.pendingCommands(),[]);
});

test('local JPEG reads preserve original image bytes instead of decoding them into UTF-8 garbage', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-jpeg-'));
  // Fixed synthetic 20x20 blue JPEG, generated from pure RGB PPM with sips.
  // This boundary verifies byte preservation, not a native canvas encoder.
  const bytes = await readFile(new URL('./fixtures/images/solid-blue-20x20.jpg', import.meta.url));
  const file = path.join(root, "Tiger'e photo.jpg");
  await writeFile(file, bytes);
  const runtime = await createAgentRuntime({ cwd: root, homeDir: root, codexHome: path.join(root, '.codex'),
    treeBridgeFactory: async () => ({ tools: [], instructions: '', close: async () => {} }) });
  try {
    const result = await runtime.call('read_file', { path: file });
    assert.equal(result.image?.mimeType, 'image/jpeg');
    assert.equal(result.image?.data, bytes.toString('base64'));
    assert.equal(result.content, undefined, 'JPEG must never become replacement characters in model text');
    const dedicated = await runtime.call('view_image', { path: file });
    assert.deepEqual(dedicated.image, result.image);
    const binary = path.join(root, 'binary.dat'); await writeFile(binary, Buffer.from([0, 255, 254]));
    await assert.rejects(runtime.call('read_file', { path: binary }), /二进制|UTF-8/);
  } finally { await runtime.close(); }
});

test('unknown tool hooks serialize the same workspace across sessions, not isolated workspaces', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'tool-hook-order-'));
  const codexHome=path.join(root,'codex'), project=path.join(root,'project'), isolated=path.join(root,'isolated');
  await mkdir(codexHome); await mkdir(project); await mkdir(isolated);
  const script=path.join(root,'hook.mjs');
  await writeFile(script,`let input='';for await(const chunk of process.stdin)input+=chunk;const event=JSON.parse(input).hook_event_name;const start=Date.now();await new Promise(r=>setTimeout(r,180));console.log(JSON.stringify({additionalContext:JSON.stringify({event,start,end:Date.now()})}));`);
  const hook={type:'command',command:`'${process.execPath}' '${script}'`};
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:{PreToolUse:[{hooks:[hook]}],PostToolUse:[{hooks:[hook]}]}}));
  const treeBridgeFactory=async()=>({tools:[],instructions:'',close:async()=>{}});
  const options={cwd:project,codexHome,homeDir:root,treeBridgeFactory};
  const first=await createAgentRuntime(options), second=await createAgentRuntime(options), other=await createAgentRuntime({...options,cwd:isolated});
  try {
    const results=await Promise.all([first.hooks('PreToolUse',{}),second.hooks('PostToolUse',{}),other.hooks('PreToolUse',{})]);
    const runs=results.map(result=>JSON.parse(result.context));
    assert.ok(runs[1].start>=runs[0].end,'same workspace mutations remain ordered across sessions');
    assert.ok(runs[2].start<runs[0].end,'isolated workspaces overlap');
    for(const result of results)for(const report of result.reports){
      for(const key of ['queueMs','resolveMs','commandMs','durationMs'])assert.ok(Number.isFinite(report[key]),key);
    }
    assert.ok(results[1].reports[0].queueMs>=100,'queue wait is measured separately');
  } finally {await Promise.all([first.close(),second.close(),other.close()]);}
});

test('explicitly parallel-safe tool hooks can overlap across calls', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'safe-tool-hooks-'));
  const codexHome=path.join(root,'codex'),project=path.join(root,'project');
  await mkdir(codexHome);await mkdir(project);
  const script=path.join(root,'hook.mjs');
  await writeFile(script,`const start=Date.now();await new Promise(r=>setTimeout(r,100));console.log(JSON.stringify({additionalContext:JSON.stringify({start,end:Date.now()})}));`);
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:'command',command:`'${process.execPath}' '${script}'`,parallelSafe:true}]}]}}));
  const runtime=await createAgentRuntime({cwd:project,codexHome,homeDir:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try {
    const [a,b]=(await Promise.all([runtime.hooks('PreToolUse',{}),runtime.hooks('PreToolUse',{})])).map(result=>JSON.parse(result.context));
    assert.ok(a.start<b.end && b.start<a.end,'safe hooks must not serialize independent reads');
  } finally {await runtime.close();}
});

test('proven read-only tool calls overlap their Hooks while an undeclared Hook still serializes', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'overlap-tool-hooks-'));
  const codexHome=path.join(root,'codex'),project=path.join(root,'project');
  await mkdir(codexHome);await mkdir(project);
  const script=path.join(root,'hook.mjs');
  // Records its own start/end so overlap is observed, not inferred.
  await writeFile(script,`const start=Date.now();await new Promise(r=>setTimeout(r,150));console.log(JSON.stringify({additionalContext:JSON.stringify({start,end:Date.now()})}));`);
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:'command',command:`'${process.execPath}' '${script}'`}]}]}}));
  const runtime=await createAgentRuntime({cwd:project,codexHome,homeDir:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try {
    const serial=(await Promise.all([runtime.hooks('PreToolUse',{}),runtime.hooks('PreToolUse',{})])).map(r=>JSON.parse(r.context));
    assert.ok(serial[1].start>=serial[0].end,'without an overlap hint the same workspace stays ordered');
    const overlap=(await Promise.all([runtime.hooks('PreToolUse',{}, {overlap:true}),runtime.hooks('PreToolUse',{}, {overlap:true})])).map(r=>JSON.parse(r.context));
    assert.ok(overlap[0].start<overlap[1].end&&overlap[1].start<overlap[0].end,'read-only tool Hooks must not wait for each other');
  } finally {await runtime.close();}
});

test('a Hook that declares parallelSafe:false keeps its queue even for read-only tools', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'exclusive-tool-hooks-'));
  const codexHome=path.join(root,'codex'),project=path.join(root,'project');
  await mkdir(codexHome);await mkdir(project);
  const script=path.join(root,'hook.mjs');
  await writeFile(script,`const start=Date.now();await new Promise(r=>setTimeout(r,150));console.log(JSON.stringify({additionalContext:JSON.stringify({start,end:Date.now()})}));`);
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:'command',command:`'${process.execPath}' '${script}'`,parallelSafe:false}]}]}}));
  const runtime=await createAgentRuntime({cwd:project,codexHome,homeDir:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try {
    const rows=(await Promise.all([runtime.hooks('PreToolUse',{}, {overlap:true}),runtime.hooks('PreToolUse',{}, {overlap:true})])).map(r=>JSON.parse(r.context));
    assert.ok(rows[1].start>=rows[0].end,'explicit configuration keeps the right to run exclusively');
  } finally {await runtime.close();}
});

test('explicitly independent hooks overlap; unknown hooks remain barriers and context order is stable', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'parallel-hooks-'));
  const codexHome=path.join(root,'codex'), project=path.join(root,'project');
  await mkdir(codexHome); await mkdir(path.join(project,'.codex'),{recursive:true});
  const hooks=[];
  for(const id of ['a','b','barrier','c']) {
    const file=path.join(root,id+'.mjs');
    await writeFile(file,`const start=Date.now();await new Promise(r=>setTimeout(r,120));console.log(JSON.stringify({additionalContext:JSON.stringify({id:${JSON.stringify(id)},start,end:Date.now()})}));`);
    hooks.push({type:'command',command:`'${process.execPath}' '${file}'`,parallelSafe:id!=='barrier'});
  }
  await writeFile(path.join(codexHome,'hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[hooks[0]]}]}}));
  await writeFile(path.join(project,'.codex/hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:hooks.slice(1)}]}}));
  const runtime=await createAgentRuntime({cwd:project,codexHome,homeDir:root});
  try {
    const result=await runtime.hooks('UserPromptSubmit',{});
    const [a,b,barrier,c]=result.context.split('\n\n').map(JSON.parse);
    assert.ok(a.start<b.end && b.start<a.end,'safe global and project hooks must overlap');
    assert.ok(barrier.start>=a.end && barrier.start>=b.end);
    assert.ok(c.start>=barrier.end);
    assert.equal(result.reports.length,4);
  } finally {await runtime.close();}
});

test('reuses global/project rules, full skills and actual lifecycle hooks without copying configuration', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tree-agent-context-'));
  const codexHome = path.join(root, 'codex');
  const project = path.join(root, 'project');
  await mkdir(path.join(codexHome, 'skills', 'demo'), { recursive: true });
  await mkdir(path.join(project, '.codex'), { recursive: true });
  await writeFile(path.join(codexHome, 'AGENTS.md'), 'GLOBAL_RULE_SENTINEL');
  await writeFile(path.join(project, 'AGENTS.md'), 'PROJECT_RULE_SENTINEL');
  const skill = '---\nname: demo\ndescription: LOCAL_METADATA_SENTINEL\n---\n' + '完整技能正文\n'.repeat(5000);
  await writeFile(path.join(codexHome, 'skills/demo/SKILL.md'), skill);
  const hook = path.join(project, 'hook.mjs');
  await writeFile(hook, `let s='';for await(const c of process.stdin)s+=c;const i=JSON.parse(s);console.log(JSON.stringify(i.hook_event_name==='Stop'?{decision:'block',reason:'FIX_REQUIRED'}:{hookSpecificOutput:{additionalContext:'HOOK_'+i.hook_event_name}}));`);
  const config = { hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop'].map(event => [event, [{ hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}`, timeout: 5 }] }]])) };
  await writeFile(path.join(project, '.codex/hooks.json'), JSON.stringify(config));
  const runtime = await createAgentRuntime({ cwd: project, codexHome, homeDir: root });
  try {
  assert.match(runtime.systemPrompt, /GLOBAL_RULE_SENTINEL/);
  assert.match(runtime.systemPrompt, /PROJECT_RULE_SENTINEL/);
  assert.ok(!runtime.systemPrompt.includes('LOCAL_METADATA_SENTINEL'), 'enabled native Skill metadata is discovered on demand');
  assert.ok(!runtime.systemPrompt.includes('完整技能正文'), 'full local Skill bodies must not be copied into every model request');
  const skills = await runtime.call('skills_list', {});
  assert.ok(skills.skills.some(item => item.name === 'demo'));
  assert.equal(skills.skills.find(item=>item.name==='demo').description,'LOCAL_METADATA_SENTINEL');
  assert.equal((await runtime.call('skills_read', { name: 'demo' })).content, skill);
  const pre = await runtime.hooks('UserPromptSubmit', { prompt: 'test', session_id: 's', turn_id: 't' });
  assert.match(pre.context, /HOOK_UserPromptSubmit/);
  const stop = await runtime.hooks('Stop', { session_id: 's', turn_id: 't' });
  assert.equal(stop.blocked, true);
  assert.match(stop.context, /FIX_REQUIRED/);
  assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), 'PROJECT_RULE_SENTINEL');
  } finally { await runtime.close(); }
});

test('large shared catalog stays searchable without being injected; refresh and duplicate names are explicit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tree-skill-index-'));
  const codexHome = path.join(root, 'codex');
  const project = path.join(root, 'project');
  await mkdir(path.join(codexHome, 'skill-registry'), { recursive: true }); await mkdir(project);
  const full = '完整正文\n'.repeat(10000);
  const file = path.join(root, 'external-SKILL.md'); await writeFile(file,full);
  const index = path.join(codexHome,'skill-registry/skills-index.json');
  const skills = Array.from({length:16000},(_,i)=>({id:`external:s${i}`,name:`s${i}`,description:`Skill ${i}`,path:path.join(root,`${i}/SKILL.md`),source:'external-library'}));
  skills[123].path = file;
  await writeFile(index,JSON.stringify({skills}));
  const runtime=await createAgentRuntime({cwd:project,codexHome,homeDir:root});
  try {
    const baselineCount = (await runtime.call('skills_list',{})).skills.length;
    assert.equal((await runtime.call('skills_list',{})).skills.filter(s=>s.source==='external-library').length,16000);
    const catalogStatus=(await runtime.call('global_config_status',{})).skillCatalog;
    assert.ok(catalogStatus.used<=catalogStatus.limit);
    assert.ok(catalogStatus.total<16000,'external library is not added to the native entry catalog');
    assert.doesNotMatch(runtime.systemPrompt,/Skill 123/);
    assert.equal((await runtime.call('skills_list',{query:'external:s123'})).skills[0].id,'external:s123');
    assert.equal((await runtime.call('skills_read',{name:'external:s123'})).content,full);
    const other=path.join(root,'other-SKILL.md'); await writeFile(other,'other');
    skills.push({id:'extra:s123',name:'s123',path:other,source:'external-library'});
    await writeFile(index,JSON.stringify({skills}));
    await runtime.hooks('SessionStart',{source:'startup'});
    assert.equal((await runtime.call('skills_list',{})).skills.length,baselineCount+1);
    assert.equal((await runtime.call('skills_read',{name:'s123'})).ok,false);
    assert.equal((await runtime.call('skills_read',{name:other})).content,'other');
    assert.ok(runtime.tools.some(t=>t.function.name==='task_tree_flow_status'));
    assert.ok(runtime.tools.some(t=>t.function.name==='task_tree_subtree'));
  } finally { await runtime.close(); }
});

test('stable global rules precede per-workspace context for cacheable worker prefixes',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-prefix-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const codexHome=path.join(root,'.codex');await mkdir(codexHome);
  await writeFile(path.join(codexHome,'AGENTS.md'),'GLOBAL_PREFIX_SENTINEL');
  const prompts=[];
  for(const name of ['first','second']){
    const cwd=path.join(root,name);await mkdir(cwd);
    const runtime=await createAgentRuntime({cwd,codexHome,homeDir:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
    try{prompts.push(runtime.systemPrompt);assert.ok(runtime.systemPrompt.indexOf('GLOBAL_PREFIX_SENTINEL')<runtime.systemPrompt.indexOf('Working directory:'),'workspace identity must follow global rules');}finally{await runtime.close();}
  }
  let shared=0;while(prompts[0][shared]&&prompts[0][shared]===prompts[1][shared])shared++;
  assert.ok(shared>4000,'static rules must stay shared across isolated workers');
  assert.ok(prompts.every(p=>p.includes('Read nested AGENTS.md')),'keep scope instructions');
});


test('workspace MCP final receipts participate in the host completion gate',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-tree-pending-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const pending=[{sessionId:'local-render',tool:'task_tree_session',running:true,needsFinalReceipt:true}];
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
  treeBridgeFactory:async()=>({tools:[],instructions:'',pending:()=>pending,close:async()=>{}})});
 t.after(()=>runtime.close());
 assert.deepEqual(runtime.pendingCommands(),pending);
 assert.match(runtime.systemPrompt,/task_tree_session/);
});

test('runtime restores its exact cold candidate before realpath and holds it until close',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-cold-access-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - test\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('test');
 const worker=await manager.createWorker('test','node',state.snapshotCommit);
 await writeFile(path.join(worker,'result.txt'),'latest unique result');await manager.compactWorkspace(worker);
 const runtime=await createAgentRuntime({cwd:worker,homeDir:root,codexHome:path.join(root,'.codex'),environment:{TASK_TREE_OWNER_PROJECT_ROOT:root},
  treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(()=>runtime.close());
 const other=createGitWorkspaceManager({projectRoot:root});
 assert.equal((await other.compactWorkspace(worker)).reason,'active-runtime');
 assert.equal((await runtime.call('read_file',{path:'result.txt'})).content,'latest unique result');
 await runtime.close();assert.equal((await other.compactWorkspace(worker)).removed,true);
});

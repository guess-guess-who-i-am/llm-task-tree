import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentRuntime} from './agent-runtime.js';
import {readGlobalExecutionProfile} from './global-execution-profile.js';

test('global execution profile reports actual rules and caps the configured maximum at twenty',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'global-profile-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'config.toml'),'[agents]\nenabled=true\nmax_concurrent_threads_per_session=33\n');
  const profile=await readGlobalExecutionProfile(root);
  assert.equal(profile.agents.configuredLimit,33);assert.equal(profile.agents.hostLimit,20);
  assert.equal(profile.sha256,(await import('node:crypto')).createHash('sha256').update(await readFile(path.join(root,'config.toml'),'utf8')).digest('hex'));
});

test('global profile observes edited lower limits and disabled multi-agent configuration',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'global-profile-limits-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const file=path.join(root,'config.toml');
  await writeFile(file,'[agents]\nmax_concurrent_threads_per_session=3\n');
  assert.equal((await readGlobalExecutionProfile(root)).agents.hostLimit,3);
  await writeFile(file,'[agents]\nenabled=false\nmax_concurrent_threads_per_session=3\n');
  assert.deepEqual((await readGlobalExecutionProfile(root)).agents,{enabled:false,configuredLimit:3,hostLimit:1});
  await writeFile(file,'[agents]\nmax_concurrent_threads_per_session=0\n');
  await assert.rejects(readGlobalExecutionProfile(root),/正整数/);
});

test('global registered expert and enclosed Skill load unchanged through the execution runtime',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'global-expert-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const home=path.join(root,'.codex'),entry=path.join(home,'resource-adapters/expert/MODULE.md'),skill=path.join(home,'resource-packages/expert/demo/skills/helper/SKILL.md');
  for(const file of [entry,skill,path.join(home,'skill-registry/resource-modules.json')])await mkdir(path.dirname(file),{recursive:true});
  const original='# Original expert\n原始主角色、成员与工作流程，不得改写。';
  await writeFile(entry,original);await writeFile(skill,'---\nname: helper\n---\n原始成员 Skill');
  await writeFile(path.join(home,'skill-registry/resource-modules.json'),JSON.stringify({schemaVersion:1,modules:[
    {id:'expert:demo:1',name:'demo',kind:'expert',path:entry,availability:{state:'unverified'}},
    {id:'skill:helper:1',name:'helper',kind:'skill',path:skill}]}));
  const runtime=await createAgentRuntime({cwd:root,codexHome:home,homeDir:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>runtime.close());
  assert.ok(runtime.tools.some(tool=>tool.function.name==='mcp_list_tools'));
  assert.equal((await runtime.call('skills_read',{name:entry})).content,original);
  assert.equal((await runtime.call('skills_read',{name:'expert:demo:1'})).content,original);
  assert.equal((await runtime.call('skills_read',{name:skill})).content,'---\nname: helper\n---\n原始成员 Skill');
  const found=await runtime.call('skills_list',{query:'demo'});assert.ok(found.skills.some(s=>s.kind==='expert'&&s.path===entry));
  const outside=path.join(root,'unregistered.md');await writeFile(outside,'private');
  await assert.rejects(runtime.call('skills_read',{name:outside}),/installed|登记/);
  await rm(entry);await symlink(outside,entry);
  await assert.rejects(runtime.call('skills_read',{name:entry}),/范围|outside|登记/);
});

test('resource status never claims experts installed when the remote catalog is absent, and observes later install',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'expert-status-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});t.after(()=>runtime.close());
 let status=await runtime.call('global_config_status',{});assert.equal(status.resources.experts.registered,0);assert.equal(status.resources.experts.state,'missing');
 const file=path.join(root,'.codex/skill-registry/resource-modules.json');await mkdir(path.dirname(file),{recursive:true});
 await writeFile(file,JSON.stringify({modules:[{id:'expert:demo:1',name:'demo',kind:'expert',path:path.join(root,'.codex/resource-adapters/demo/MODULE.md')}]}));
 status=await runtime.call('global_config_status',{});assert.equal(status.resources.experts.registered,1);assert.equal(status.resources.experts.state,'registered');assert.equal(status.resources.experts.executionVerified,false);
 assert.doesNotMatch(runtime.systemPrompt,/全局配置、专家和 MCP 已接入/);
});

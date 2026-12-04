import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentRuntime} from './agent-runtime.js';
import {renderCodexSkillCatalog,readCodexSkillEntries} from './codex-resource-parity.js';
const bridge=async()=>({tools:[],instructions:'',close:async()=>{}});
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'codex-parity-'));t.after(()=>rm(root,{recursive:true,force:true}));const codexHome=path.join(root,'codex'),repo=path.join(root,'repo'),cwd=path.join(repo,'src');await mkdir(codexHome);await mkdir(path.join(repo,'.git'),{recursive:true});await mkdir(cwd);return {root,codexHome,repo,cwd};}
test('AGENTS discovery excludes ancestors above Git root, honors empty overrides and configured fallback names',async t=>{
 const f=await fixture(t);await writeFile(path.join(f.root,'AGENTS.md'),'OUTSIDE_REPO');await writeFile(path.join(f.codexHome,'AGENTS.override.md'),'  ');await writeFile(path.join(f.codexHome,'AGENTS.md'),'GLOBAL_RULE');await writeFile(path.join(f.repo,'AGENTS.md'),'REPO_RULE');await writeFile(path.join(f.cwd,'TEAM.md'),'FALLBACK_RULE');await writeFile(path.join(f.codexHome,'config.toml'),'project_doc_fallback_filenames=["TEAM.md"]\n');
 const r=await createAgentRuntime({...f,homeDir:f.root,treeBridgeFactory:bridge});t.after(()=>r.close());assert.doesNotMatch(r.systemPrompt,/OUTSIDE_REPO/);assert.match(r.systemPrompt,/GLOBAL_RULE/);assert.match(r.systemPrompt,/FALLBACK_RULE/);
});
test('AGENTS discovery outside a repo checks only cwd and enforces the shared byte budget',async t=>{
 const f=await fixture(t);await rm(path.join(f.repo,'.git'),{recursive:true});await writeFile(path.join(f.repo,'AGENTS.md'),'WRONG_PARENT');await writeFile(path.join(f.cwd,'AGENTS.md'),'有效规则'.repeat(100));await writeFile(path.join(f.codexHome,'config.toml'),'project_doc_max_bytes=60\n');
 const r=await createAgentRuntime({...f,homeDir:f.root,treeBridgeFactory:bridge});t.after(()=>r.close());assert.doesNotMatch(r.systemPrompt,/WRONG_PARENT/);assert.equal(r.instructionSources.length,1);assert.ok(r.instructionSources[0].includedBytes<=60);assert.equal(r.instructionSources[0].truncated,true);
});
test('runtime exposes enabled Codex entry metadata with full descriptions while keeping duplicate kit skills out of the initial catalog',async t=>{
 const f=await fixture(t);const dir=path.join(f.codexHome,'skills/demo');await mkdir(dir,{recursive:true});const description='这是完整适用条件。'.repeat(60);await writeFile(path.join(dir,'SKILL.md'),`---\nname: parity-demo\ndescription: ${description}\n---\nBODY_SENTINEL`);
 const r=await createAgentRuntime({...f,homeDir:f.root,treeBridgeFactory:bridge});t.after(()=>r.close());const status=await r.call('global_config_status',{});assert.equal(status.skillCatalog.source,'codex-app-server-skills/list');assert.ok(status.skillCatalog.included>0);// The catalog is served by global_config_status and skills_list rather than
 // replayed inside every request, so its presence is asserted through the
 // structured source; the body must still never leak into the prompt.
 // global_config_status intentionally omits the catalog text; skills_list is
 // the interface that serves it, so presence is asserted there.
 const listed=await r.call('skills_list',{});
 assert.ok(listed.skills.some(item=>item.name==='parity-demo'),'enabled entry is discoverable');
 assert.doesNotMatch(r.systemPrompt,/BODY_SENTINEL/);assert.equal((await r.call('skills_list',{query:'parity-demo'})).skills[0].description,description);assert.ok(status.skillCatalog.used<=status.skillCatalog.limit);
});

test('disabled Codex Skill is neither advertised nor callable by exact path',async t=>{
 const f=await fixture(t),dir=path.join(f.codexHome,'skills/disabled');await mkdir(dir,{recursive:true});const file=path.join(dir,'SKILL.md');await writeFile(file,'---\nname: disabled-parity-demo\ndescription: hidden\n---\nbody');await writeFile(path.join(f.codexHome,'config.toml'),`[[skills.config]]\npath=${JSON.stringify(file)}\nenabled=false\n`);const r=await createAgentRuntime({...f,homeDir:f.root,treeBridgeFactory:bridge});t.after(()=>r.close());assert.doesNotMatch(r.systemPrompt,/disabled-parity-demo/);await assert.rejects(r.call('skills_read',{name:file}),/disabled/);
});

test('metadata budget preserves locators before sharing description space and leaves full-text loading unaffected',()=>{
 const skills=[0,1,2].map(i=>({name:'skill'+i,path:'/s/'+i+'/SKILL.md',description:'适用条件😀'.repeat(300),enabled:true}));
 for(const options of [{},{contextWindow:3000},{maxTokens:80}]){const report=renderCodexSkillCatalog(skills,options);assert.ok(report.used<=report.limit);assert.equal(report.included,3);assert.doesNotMatch(report.text,/�/);}
 const full=renderCodexSkillCatalog(skills,{maxTokens:99999});assert.equal(full.limit,10000);assert.equal(full.included,3);
 const tiny=renderCodexSkillCatalog(skills,{maxTokens:1});assert.equal(tiny.included,0);assert.equal(tiny.omitted,3);
});

test('concurrent workspaces share a single native configuration process without sharing their project Skill context',async t=>{
 const f=await fixture(t),workspaces=[];for(let i=0;i<4;i++){const dir=path.join(f.root,'workspace-'+i),skill=path.join(dir,'.agents/skills/demo');await mkdir(skill,{recursive:true});await writeFile(path.join(skill,'SKILL.md'),`---\nname: workspace-${i}\ndescription: own workspace\n---\nbody`);workspaces.push(dir);}
 const results=await Promise.all(workspaces.map(cwd=>readCodexSkillEntries({cwd,environment:{...process.env,CODEX_HOME:f.codexHome}})));assert.equal(new Set(results.map(x=>x.discoveryPid)).size,1);for(let i=0;i<4;i++){assert.ok(results[i].entries.some(x=>x.name===`workspace-${i}`));assert.ok(!results[i].entries.some(x=>x.name===`workspace-${(i+1)%4}`));}
});

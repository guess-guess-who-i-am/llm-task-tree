import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentRuntime} from './agent-runtime.js';

test('enabled Skill catalogs are discovered on demand, including the final original workflow, without replaying metadata per round',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'context-layers-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const codexHome=path.join(root,'codex'),project=path.join(root,'project');
 await mkdir(project,{recursive:true});await mkdir(codexHome,{recursive:true});
 await writeFile(path.join(codexHome,'AGENTS.md'),'GLOBAL_TASK_CONTRACT');
 await writeFile(path.join(project,'AGENTS.md'),'PROJECT_TASK_CONTRACT');
 const originals=[];
 for(let i=0;i<36;i++){
  const name=`workflow-${String(i).padStart(2,'0')}`,file=path.join(codexHome,'skills',name,'SKILL.md');
  const content=`---\nname: ${name}\ndescription: REPLAYED_CATALOG_METADATA ${'具体适用问题与排除条件'.repeat(30)}\n---\nOriginal role ${i}\nFirst investigate; delegate only independent ready work.\n`;
  await mkdir(path.dirname(file),{recursive:true});await writeFile(file,content);originals.push({name,file,content});
 }
 const runtime=await createAgentRuntime({cwd:project,codexHome,homeDir:root,
  treeBridgeFactory:async()=>({tools:[],instructions:'TREE_TOOL_CONTRACT',close:async()=>{}})});
 t.after(()=>runtime.close());
 for(const original of [originals[0],originals.at(-1)]){
  const found=await runtime.call('skills_list',{query:original.name});
  assert.equal(found.skills.length,1);assert.equal(found.skills[0].path,original.file);
  assert.equal((await runtime.call('skills_read',{name:original.file})).content,original.content);
  assert.equal(await readFile(original.file,'utf8'),original.content);
 }
 assert.match(runtime.systemPrompt,/GLOBAL_TASK_CONTRACT/);assert.match(runtime.systemPrompt,/PROJECT_TASK_CONTRACT/);
 assert.match(runtime.systemPrompt,/TREE_TOOL_CONTRACT/);assert.match(runtime.systemPrompt,/skills_list\(query\)/);
 assert.doesNotMatch(runtime.systemPrompt,/- workflow-00:|REPLAYED_CATALOG_METADATA/,'discoverable metadata must not be fixed input on every round');
 assert.equal((await runtime.call('skills_list',{})).skills.filter(s=>s.name.startsWith('workflow-')).length,36);
});

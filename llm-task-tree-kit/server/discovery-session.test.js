import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,chmod,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentRuntime} from './agent-runtime.js';
import {readCodexSkillEntries} from './codex-resource-parity.js';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'discovery-session-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const home=path.join(root,'codex'),cwd=path.join(root,'project'),cli=path.join(root,'codex-cli'),log=path.join(root,'rpc.jsonl');await mkdir(home);await mkdir(cwd);
 await writeFile(cli,`#!${process.execPath}
import('node:readline').then(({createInterface})=>{const fs=require('node:fs');const log=${JSON.stringify(log)};
createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);fs.appendFileSync(log,JSON.stringify(q)+'\\n');if(!q.id)return;
const result=q.method==='initialize'?{}:q.method==='config/read'?{config:{}}:{data:[{skills:[],errors:[]}]};
const delay=q.params?.cwds?.[0]?.endsWith('hang')?20000:q.params?.cwds?.[0]?.endsWith('slow')?14000:0;
setTimeout(()=>console.log(JSON.stringify({id:q.id,result})),delay);});});
`);await chmod(cli,0o755);
 const environment={...process.env,CODEX_HOME:home,TASK_TREE_CODEX:cli};return {root,home,cwd,cli,log,environment};
}
test('unchanged SessionStart reuses initial discovery; explicit refresh still reloads',async t=>{
 const f=await fixture(t);const r=await createAgentRuntime({cwd:f.cwd,codexHome:f.home,homeDir:f.root,environment:f.environment,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});t.after(()=>r.close());
 await r.hooks('SessionStart',{source:'startup'});
 const requests=()=>readFile(f.log,'utf8').then(s=>s.trim().split('\n').map(s=>JSON.parse(s)).filter(q=>q.method==='skills/list'));
 assert.equal((await requests()).length,1,'unchanged catalog is discovered once per session');
 await r.call('skills_list',{refresh:true});assert.equal((await requests()).length,2);
 const skill=path.join(f.cwd,'.agents/skills/added');await mkdir(skill,{recursive:true});await writeFile(path.join(skill,'SKILL.md'),'---\nname: session-added\ndescription: added after bootstrap\n---\nbody');
 await r.hooks('SessionStart',{source:'startup'});assert.equal((await requests()).length,3,'real resource change invalidates discovery');
 assert.ok((await r.call('skills_list',{})).skills.some(s=>s.name==='session-added'));
 await r.hooks('SessionStart',{source:'startup'});assert.equal((await requests()).length,3,'unchanged subsequent startup also reuses it');
});
test('a timed out RPC identifies its method and does not terminate sibling requests',async t=>{
 const f=await fixture(t);for(const name of ['hang','slow'])await mkdir(path.join(f.root,name));
 const results=await Promise.allSettled(['hang','slow'].map(async name=>{if(name==='slow')await new Promise(r=>setTimeout(r,2000));return readCodexSkillEntries({cwd:path.join(f.root,name),environment:f.environment});}));
 assert.equal(results[0].status,'rejected');assert.equal(results[0].reason.code,'CODEX_DISCOVERY_TIMEOUT');assert.equal(results[0].reason.method,'skills/list');
 assert.equal(results[1].status,'fulfilled','one caller timeout must not kill shared discovery');
});

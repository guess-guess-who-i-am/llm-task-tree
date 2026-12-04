import {spawn} from 'node:child_process';
import {readFile,stat,mkdir,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {codexExecutable} from './global-mcp.js';

// One read-only configuration transport per Codex home, shared by concurrent
// Agent sessions. No thread/start, turn/start, model or login request is sent.
const discoveryClients=new Map();
function discoveryClient(cwd,environment){
  const home=environment.CODEX_HOME;
  let existing=discoveryClients.get(home);if(existing)return existing;
  const child=spawn(codexExecutable(environment),['app-server'],{cwd,env:environment,stdio:['pipe','pipe','pipe']});
  const pending=new Map();let buffer='',stderr='',next=0,closed=false,leases=0,idle;
  const fail=error=>{if(closed)return;closed=true;clearTimeout(idle);if(discoveryClients.get(home)===client)discoveryClients.delete(home);for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(error);}pending.clear();child.stdin.end();child.kill();};
  const send=message=>child.stdin.write(JSON.stringify(message)+'\n');
  const request=(method,params)=>new Promise((resolve,reject)=>{
    if(closed){reject(new Error('Codex 配置发现连接已关闭'));return;}
    const id=++next,started=performance.now(),timer=setTimeout(()=>{
      pending.delete(id);
      // A request timeout is not a broken transport. Discard its late reply,
      // while siblings continue using their own deadlines and request IDs.
      reject(Object.assign(new Error(`Codex 配置发现 ${method} 超时；未替换为另一套目录`),
        {code:'CODEX_DISCOVERY_TIMEOUT',method,requestId:id,durationMs:performance.now()-started}));
      // Discovery competes with running agents for the same machine. A 15 s
      // deadline made a loaded host report a configuration failure; 30 s keeps
      // the failure real while surviving a busy checkout wave.
    },30000);
    pending.set(id,{resolve,reject,timer});send({id,method,params});
  });
  child.stdin.on('error',()=>{});child.stderr.on('data',data=>{stderr=(stderr+data).slice(-1000);});
  child.on('error',error=>fail(new Error(`Codex 配置发现失败 (${error.code||'SPAWN_FAILED'})`)));
  child.on('close',code=>fail(new Error(`Codex 配置发现提前结束 (${code}); ${stderr}`)));
  child.stdout.setEncoding('utf8').on('data',data=>{buffer+=data;for(;;){const i=buffer.indexOf('\n');if(i<0)break;const line=buffer.slice(0,i);buffer=buffer.slice(i+1);let message;try{message=JSON.parse(line);}catch{continue;}const entry=pending.get(message.id);if(!entry)continue;pending.delete(message.id);clearTimeout(entry.timer);message.error?entry.reject(new Error(`Codex 配置发现错误：${message.error.message}`)):entry.resolve(message.result);}});
  const client={pid:child.pid,request,acquire(){clearTimeout(idle);leases++;},release(){if(--leases===0){idle=setTimeout(()=>fail(new Error('配置发现空闲回收')),250);idle.unref();child.unref();child.stdin.unref?.();child.stdout.unref?.();child.stderr.unref?.();}},ready:null};
  discoveryClients.set(home,client);
  client.ready=request('initialize',{clientInfo:{name:'task-tree-config-discovery',version:'1'}}).then(()=>send({method:'initialized'}));
  client.ready.catch(fail);
  return client;
}
export async function readCodexSkillEntries({cwd,environment,signal}) {
  signal?.throwIfAborted();await mkdir(environment.CODEX_HOME,{recursive:true});
  const client=discoveryClient(cwd,environment);client.acquire();
  // Caller cancellation does not cancel sibling configuration reads.
  try{
    await client.ready;signal?.throwIfAborted();
    const [skills,settings]=await Promise.all([client.request('skills/list',{cwds:[cwd],forceReload:true}),client.request('config/read',{cwd,includeLayers:false})]);
    signal?.throwIfAborted();const result=skills?.data?.[0],c=settings?.config;
    if(!Array.isArray(result?.skills)||!c)throw new Error('Codex 配置发现未返回有效目录或配置');
    return {entries:result.skills,errors:result.errors||[],discoveryPid:client.pid,configuration:{instructions:{maxBytes:c.project_doc_max_bytes??32768,fallbackFilenames:c.project_doc_fallback_filenames||[],projectRootMarkers:c.project_root_markers||['.git']},skillMetadata:{...(c.skills?.max_context_tokens?{maxTokens:c.skills.max_context_tokens}:{}),...(c.model_context_window?{contextWindow:c.model_context_window}:{})}}};
  }finally{client.release();}
}

export async function projectDirectories(cwd,markers=['.git']){
  const ancestors=[];let root;
  for(let dir=cwd;;dir=path.dirname(dir)){
    ancestors.unshift(dir);
    for(const marker of markers)try{await stat(path.join(dir,marker));root=dir;break;}catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;}
    if(root||path.dirname(dir)===dir)break;
  }
  return root?ancestors:[cwd];
}
async function firstNonempty(directory,names){
  for(const name of names){const file=path.join(directory,name);let content;
    try{content=await readFile(file,'utf8');}catch(error){if(['ENOENT','ENOTDIR'].includes(error.code))continue;throw error;}
    if(content.trim())return {file,content};
  }
}
const digest=text=>createHash('sha256').update(text).digest('hex');
const takeBytes=(text,limit)=>{let result='',used=0;for(const ch of text){const size=Buffer.byteLength(ch);if(used+size>limit)break;result+=ch;used+=size;}return result;};
export async function readCodexInstructions({cwd,codexHome,configuration={}}){
  const directories=await projectDirectories(cwd,configuration.projectRootMarkers);
  const global=await firstNonempty(codexHome,['AGENTS.override.md','AGENTS.md']);
  const files=global?[global]:[],seen=new Set(files.map(row=>row.file));
  for(const directory of directories){const row=await firstNonempty(directory,['AGENTS.override.md','AGENTS.md',...(configuration.fallbackFilenames||[])]);if(row&&!seen.has(row.file)){files.push(row);seen.add(row.file);}}
  let remaining=configuration.maxBytes??32768;const rules=[],sources=[];
  for(const {file,content} of files){if(remaining<=0)break;const included=takeBytes(content,remaining);const includedBytes=Buffer.byteLength(included);remaining-=includedBytes;
    rules.push(`Instruction source: ${file}\n${included}`);sources.push({path:file,sha256:digest(content),includedBytes,truncated:included!==content});
  }
  return {rules,sources,directories};
}

// Same budget and round-robin description allocation as Codex ext/skills/render.rs.
// Token cost is Codex's approximate UTF-8 byte count / 4, not model billing usage.
export function renderCodexSkillCatalog(entries,{maxTokens,contextWindow}={}){
  const mode=maxTokens||contextWindow?'tokens':'characters';
  const limit=maxTokens?Math.min(maxTokens,10000):contextWindow?Math.max(1,Math.floor(contextWindow*.02)):8000;
  const cost=text=>mode==='tokens'?Math.ceil(Buffer.byteLength(text)/4):[...text].length;
  const rows=entries.filter(s=>s.enabled!==false).map(s=>({...s,chars:[...(s.description||'')].slice(0,1024)}));
  const render=(s,n)=>`- ${s.name}: ${n?s.chars.slice(0,n).join('')+' ':''}(file: ${s.path})\n`;
  let used=0;const selected=[];
  const full=rows.map(s=>render(s,s.chars.length));
  if(full.reduce((sum,line)=>sum+cost(line),0)<=limit){selected.push(...rows.map(s=>({s,n:s.chars.length})));}
  else{
    for(const s of rows){const minimum=cost(render(s,0));if(used+minimum<=limit){selected.push({s,n:0});used+=minimum;}}
    if(selected.length===rows.length){for(;;){let changed=false;for(const row of selected){if(row.n===row.s.chars.length)continue;const delta=cost(render(row.s,row.n+1))-cost(render(row.s,row.n));if(used+delta<=limit){row.n++;used+=delta;changed=true;}}if(!changed)break;}}
  }
  const text=selected.map(({s,n})=>render(s,n)).join('');used=selected.reduce((sum,{s,n})=>sum+cost(render(s,n)),0);
  return {text,source:'codex-app-server-skills/list',total:rows.length,included:selected.length,omitted:rows.length-selected.length,truncatedDescriptions:selected.filter(({s,n})=>n<s.chars.length).length,mode,limit,used};
}

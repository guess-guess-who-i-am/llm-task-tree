import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import which from 'which';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv';
import {randomUUID} from 'node:crypto';

// SDK 1.32.1 always creates a request timer, including timeout:0. Keep its
// protocol, validation and cancellation machinery; suppress only the timer for
// explicitly deadline-free execution. Discovery/handshake retain their timers.
class ExecutionClient extends Client {
  _setupTimeout(id,timeout,...rest){
    if(timeout===0)return;
    return super._setupTimeout(id,timeout,...rest);
  }
}
const waitDuration=(value,fallback)=>Number.isFinite(value)?Math.max(0,Math.min(30000,value)):fallback;

const execute=promisify(execFile);
const definition=(name,description,properties,required=[])=>({type:'function',function:{name,description,
  parameters:{type:'object',properties,required,additionalProperties:false}}});
const string={type:'string'};
export const GLOBAL_MCP_TOOLS=[
  definition('mcp_list_tools','Discover enabled global Codex MCP services, including plugins. With server, reads the current real tool names and schemas, including newly added tools. refresh:true reloads installed configuration; with server also reconnects it when no calls remain active. Does not interrupt active calls. Disabled services never start. task_tree uses the existing workspace bridge.',{server:string,query:string,refresh:{type:'boolean'}}),
  definition('mcp_call_tool','Call an enabled global MCP service by exact tool name/schema. No execution lifetime deadline. Waits up to yieldMs (default 10000, max 30000); running:true means still executing, NOT success. Use mcp_session poll/stop with its sessionId, never repeat a yielded call. Preserves MCP content/images/structuredContent/isError. External writes/messages require user authorization.',{server:string,name:string,arguments:{type:'object'},yieldMs:{type:'number',minimum:0,maximum:30000}},['server','name','arguments']),
  definition('mcp_session','Read the final result of this Agent runtime\'s yielded MCP call, or cancel that call without disconnecting sibling calls. poll/stop waits at most waitMs, never imposes a tool lifetime deadline. running:true is not completion; a completed result is delivered once. Cancellation requests are cooperative; verify external side effects independently.',{sessionId:string,action:{type:'string',enum:['poll','stop']},waitMs:{type:'number',minimum:0,maximum:30000}},['sessionId','action'])
];

export function codexExecutable(env){
  const candidates=[env.TASK_TREE_CODEX,env.CODEX_CLI_PATH,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex'];
  const configured=candidates.find(file=>file&&existsSync(file));
  if(configured)return configured;
  // Resolve host installation independently from a tool caller's narrowed PATH.
  // Return an absolute filename; the caller keeps its own command directories.
  const installationPath=[env.PATH,process.env.PATH,path.join(os.homedir(),'.local/bin'),
    ...(process.platform==='win32'?[]:['/usr/local/bin','/usr/bin'])].filter(Boolean).join(path.delimiter);
  return which.sync('codex',{path:installationPath,pathExt:env.PATHEXT,nothrow:true})||'codex';
}

// Codex owns TOML layering and installed-plugin configuration. Do not reproduce
// its parser or expose transport env/header values to model-visible metadata.
export async function effectiveMcpServers({cwd,environment,signal}){
  let stdout;
  try{({stdout}=await execute(codexExecutable(environment),['mcp','list','--json'],{
    cwd,env:environment,signal,timeout:15000,maxBuffer:8*1024*1024}));}
  catch(error){throw Object.assign(new Error(`无法读取全局 MCP 有效配置 (${error.code||'CLI_FAILED'})；未猜测或启用替代配置`),{code:'GLOBAL_MCP_CONFIG_UNAVAILABLE'});}
  const servers=JSON.parse(stdout);
  if(!Array.isArray(servers))throw new Error('全局 MCP 配置清单格式无效');
  return servers;
}

export function createGlobalMcp({cwd,environment,signal,loadServers=effectiveMcpServers}={}){
  const sessions=new Map();
  const operations=new Map();
  let inventory,closed=false,closing;
  const check=()=>{signal?.throwIfAborted();if(closed)throw new Error('全局 MCP 会话已关闭');};
  const servers=async()=>{check();return inventory ||= loadServers({cwd,environment,signal}).catch(error=>{inventory=undefined;throw error;});};
  const describe=server=>({name:server.name,enabled:server.enabled===true,
    ...(server.disabled_reason?{disabledReason:server.disabled_reason}:{}),
    transport:server.transport?.type,source:'global-codex',
    ...(server.name==='task_tree'?{route:'workspace-task-tree-bridge'}:{})});
  const connect=async name=>{
    check();
    const configuration=(await servers()).find(server=>server.name===name);
    if(!configuration)throw new Error(`全局 MCP 未登记：${name}`);
    if(!configuration.enabled)throw new Error(`全局 MCP 已禁用：${name}`);
    if(name==='task_tree')throw new Error('task_tree 使用本工作区已有的 task_tree_* 工具，禁止启动指向其它树的重复服务');
    if(!sessions.has(name)){
      const opening=(async()=>{
        const transportConfig=configuration.transport;
        let transport;
        if(transportConfig?.type==='stdio'){
          const env={};
          for(const key of ['PATH','HOME','USER','LOGNAME','SHELL','TMPDIR','TEMP','TMP','SystemRoot','WINDIR','APPDATA','LOCALAPPDATA',...(transportConfig.env_vars||[])]){
            if(environment[key]!==undefined)env[key]=environment[key];
          }
          Object.assign(env,transportConfig.env||{});
          transport=new StdioClientTransport({command:transportConfig.command,args:transportConfig.args||[],
            cwd:transportConfig.cwd||cwd,env,stderr:'pipe'});
          // Consume diagnostics without copying tokens or transport environment
          // into model context/logs. SDK errors retain protocol failure details.
          transport.stderr?.resume();
        }else if(transportConfig?.type==='streamable_http'){
          const headers={...transportConfig.http_headers};
          for(const [key,variable] of Object.entries(transportConfig.env_http_headers||{})){
            if(!environment[variable])throw new Error(`MCP ${name} 缺少已配置的请求头环境变量`);
            headers[key]=environment[variable];
          }
          if(transportConfig.bearer_token_env_var){
            const token=environment[transportConfig.bearer_token_env_var];
            if(!token)throw new Error(`MCP ${name} 缺少已配置的授权环境变量`);
            headers.Authorization=`Bearer ${token}`;
          }
          transport=new StreamableHTTPClientTransport(new URL(transportConfig.url),{requestInit:{headers}});
        }else throw new Error(`MCP ${name} 不支持的传输：${transportConfig?.type}`);
        const client=new ExecutionClient({name:'task-tree-global-runtime',version:'1.0.0'},{capabilities:{}});
        const timeout=(configuration.startup_timeout_sec||15)*1000;
        try{
          await client.connect(transport,{signal,timeout:(configuration.startup_timeout_sec||15)*1000});
          check();
          const tools=[],cursors=new Set();let cursor;
          do{
            const page=await client.listTools(cursor?{cursor}:undefined,{signal,timeout});
            tools.push(...page.tools);cursor=page.nextCursor;
            if(cursor&&cursors.has(cursor))throw new Error('MCP 工具目录重复分页游标');
            if(cursor)cursors.add(cursor);
          }while(cursor);
          check();
          const validator=new AjvJsonSchemaValidator();
          const validators=new Map(tools.map(tool=>[tool.name,validator.getValidator(tool.inputSchema)]));
          return {client,tools,validators,timeout};
        }catch(error){await client.close().catch(()=>{});throw error;}
      })();
      sessions.set(name,opening);
      opening.catch(()=>{if(sessions.get(name)===opening)sessions.delete(name);});
    }
    return sessions.get(name);
  };
  const refreshTools=async session=>{
    const tools=[],cursors=new Set();let cursor;
    do{
      const page=await session.client.listTools(cursor?{cursor}:undefined,{signal,timeout:session.timeout});
      tools.push(...page.tools);cursor=page.nextCursor;
      if(cursor&&cursors.has(cursor))throw new Error('MCP 工具目录重复分页游标');
      if(cursor)cursors.add(cursor);
    }while(cursor);
    const validator=new AjvJsonSchemaValidator();
    const validators=new Map(tools.map(tool=>[tool.name,validator.getValidator(tool.inputSchema)]));
    // Publish one complete catalog, never a half-populated page.
    session.tools=tools;session.validators=validators;
  };
  const receipt=async(entry,waitMs)=>{
    let timer;
    if(!entry.finished&&waitMs>0)try{await Promise.race([entry.done,new Promise(resolve=>{timer=setTimeout(resolve,waitMs);})]);}
    finally{clearTimeout(timer);}
    const state={sessionId:entry.id,server:entry.server,name:entry.name,running:!entry.finished,
      elapsedMs:(entry.endedAt||Date.now())-entry.startedAt,cancelled:entry.controller.signal.aborted,timedOut:false};
    if(!entry.finished)return {...state,next:'调用仍在执行；使用 mcp_session poll/stop，不要重新发起相同操作。'};
    if(entry.observed)return {...state,alreadyDelivered:true};
    entry.observed=true;
    const result=entry.result;entry.result=undefined;
    if(entry.error)return {...state,ok:false,isError:true,content:[{type:'text',text:entry.error}]};
    return {...result,...state};
  };
  const close=()=>{
    if(closing)return closing;
    closed=true;signal?.removeEventListener('abort',abort);
    for(const entry of operations.values())if(!entry.finished)entry.controller.abort(new Error('Agent runtime closed'));
    return closing=(async()=>{
      await Promise.allSettled([...sessions.values()].map(async promise=>{const session=await promise;await session.client.close();}));
      sessions.clear();
      operations.clear();
    })();
  };
  const abort=()=>{void close();};signal?.addEventListener('abort',abort,{once:true});
  return {tools:GLOBAL_MCP_TOOLS,close,
    pending:owner=>[...operations.values()].filter(entry=>!entry.observed&&(owner===undefined || entry.owner===owner)).map(entry=>({sessionId:entry.id,tool:'mcp_session',server:entry.server,name:entry.name,running:!entry.finished,needsFinalReceipt:true})),
    async release(owner){
      const entries=[...operations.values()].filter(entry=>entry.owner===owner);
      for(const entry of entries)if(!entry.finished)entry.controller.abort(new Error('Agent session closed'));
      await Promise.allSettled(entries.map(entry=>entry.done));
      for(const entry of entries)operations.delete(entry.id);
    },
    async call(name,args,{owner,signal:ownerSignal}={}){
      check();ownerSignal?.throwIfAborted();
      if(name==='mcp_list_tools'){
        if(args.refresh){
          if(args.server){
            if([...operations.values()].some(entry=>entry.server===args.server&&!entry.finished))throw new Error('该 MCP 服务仍有调用运行；等待完成或用 mcp_session 取消后再重连');
            const previous=sessions.get(args.server);
            sessions.delete(args.server);
            if(previous){const session=await previous.catch(()=>null);await session?.client.close();}
          }
          inventory=undefined;
        }
        if(!args.server)return {servers:(await servers()).map(describe),discovery:'提供 server 按需连接；调用前读取真实 Schema。'};
        const existing=sessions.has(args.server);
        const session=await connect(args.server),query=String(args.query||'').toLowerCase();
        if(existing)await refreshTools(session);
        return {server:args.server,instructions:session.client.getInstructions(),serverInfo:session.client.getServerVersion(),tools:session.tools.filter(tool=>!query||`${tool.name} ${tool.description||''}`.toLowerCase().includes(query))};
      }
      if(name==='mcp_call_tool'){
        const session=await connect(args.server);
        if(!session.tools.some(tool=>tool.name===args.name))throw new Error(`MCP ${args.server} 没有工具 ${args.name}`);
        const validation=session.validators.get(args.name)(args.arguments);
        if(!validation.valid)throw new Error(`MCP 工具输入无效：${validation.errorMessage}`);
        check();
        const controller=new AbortController();
        const entry={id:randomUUID(),owner,server:args.server,name:args.name,startedAt:Date.now(),controller,finished:false,observed:false};
        operations.set(entry.id,entry);
        entry.done=session.client.callTool({name:args.name,arguments:args.arguments},undefined,
          {signal:AbortSignal.any([signal,ownerSignal,controller.signal].filter(Boolean)),timeout:0})
          .then(result=>{entry.result=result;},error=>{entry.error=String(error.message||error);})
          .finally(()=>{entry.finished=true;entry.endedAt=Date.now();});
        return receipt(entry,waitDuration(args.yieldMs,10000));
      }
      if(name==='mcp_session'){
        const entry=operations.get(args.sessionId);
        if(!entry || entry.owner!==owner)throw new Error('找不到本 Agent 会话的 MCP sessionId');
        if(!['poll','stop'].includes(args.action))throw new Error('MCP 会话 action 仅支持 poll 或 stop');
        if(args.action==='stop'&&!entry.finished)entry.controller.abort(new Error('用户取消此 MCP 调用'));
        return receipt(entry,waitDuration(args.waitMs,args.action==='stop'?1000:10000));
      }
      throw new Error(`Unknown global MCP tool: ${name}`);
    }
  };
}

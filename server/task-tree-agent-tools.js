import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {createGlobalMcp, GLOBAL_MCP_TOOLS} from './global-mcp.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = 'workspace-tree';
const sessionName = 'task_tree_session';

// Use the same SDK transport, deadline-free execution and isolated cancellation
// as global MCP. A wait budget yields control; it never retries/cancels a write.
export async function createTaskTreeAgentTools({cwd, environment = {}, signal, yieldMs = 10000} = {}) {
  const mcp = createGlobalMcp({cwd, environment:{...process.env,...environment}, signal,
    loadServers:async()=>[{name:server,enabled:true,transport:{type:'stdio',command:process.execPath,
      args:[path.join(root,'scripts','mcp-server.mjs'),'--project-root',path.resolve(cwd || process.cwd())],
      cwd:root,env:environment}}]});
  const project = result => {
    if(result.running || result.alreadyDelivered)return {...result,next:result.running
      ? '调用仍在执行；使用 task_tree_session poll 查看进度和最终回执，疑似挂起时先诊断再 stop；不要重复发起相同操作。'
      : undefined};
    const text = result?.content?.filter(item=>item.type==='text').map(item=>item.text).join('\n');
    if(result?.isError)throw new Error(text || '任务树工具失败');
    // Preserve the full multimodal envelope and metadata, also on a late poll.
    if(result?.content?.some(item=>item.type!=='text'))return result;
    let value;
    try{value=text?JSON.parse(text):result;}catch{return result;}
    return value && typeof value==='object' && !Array.isArray(value)
      ? {...value,sessionId:result.sessionId,running:false,cancelled:result.cancelled} : value;
  };
  try {
    const listed=await mcp.call('mcp_list_tools',{server});
    const session=GLOBAL_MCP_TOOLS.find(tool=>tool.function.name==='mcp_session');
    const tools=listed.tools.map(item=>({type:'function',function:{name:item.name,
      description:item.description||'',
      parameters:item.inputSchema || {type:'object',properties:{}}}}));
    tools.push({...session,function:{...session.function,name:sessionName,
      description:'查询本 Agent 本地任务树长调用的最终回执或停止单个调用。poll/stop，waitMs 默认10000、最多30000；running不是成功；不重发原调用，停止后核对写入副作用。',
      parameters:session.function.parameters}});
    const instructions=[listed.instructions || '', '任务树工具长调用等待10秒后返回 running 和 sessionId，原调用仍执行；用 task_tree_session poll 取最终回执，疑似卡住先诊断再 stop。不要重发写入。例：{"sessionId":"返回的sessionId","action":"poll","waitMs":10000}。重复等待没有进展时检查工具子进程或服务；不能把 running 当成功，停止后核对已有写入。'].join('\n');
    const createSession=({signal:ownerSignal}={})=>{
      const owner=Symbol('tree-session');
      const controller=new AbortController();
      const combined=AbortSignal.any([ownerSignal,controller.signal].filter(Boolean));
      let closing;
      return {tools,instructions,serverInfo:listed.serverInfo || '',
        pending:()=>mcp.pending(owner).map(item=>({...item,tool:sessionName})),
        call:async(name,args={})=>project(name===sessionName
          ? await mcp.call('mcp_session',args,{owner,signal:combined})
          : await mcp.call('mcp_call_tool',{server,name,arguments:args,yieldMs},{owner,signal:combined})),
        close:()=>{controller.abort(new Error('Agent session closed'));return closing ||= mcp.release(owner);}};
    };
    return {...createSession({signal}),createSession,close:()=>mcp.close()};
  }catch(error){await mcp.close();throw error;}
}

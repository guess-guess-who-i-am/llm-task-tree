import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGlobalMcp} from './global-mcp.js';
import {createServer} from 'node:http';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {readRequestText} from './test-request-body.js';

test('global MCP uses real initialize/list pagination/call, validates before side effects and isolates cwd/env',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'global-mcp-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const calls=path.join(cwd,'calls');let inventories=0;
  const loadServers=async()=>{inventories++;return [
    {name:'fixture',enabled:true,transport:{type:'stdio',command:process.execPath,
      args:[path.join(import.meta.dirname,'fixtures/global-mcp-server.mjs')],env:{FIXTURE_VALUE:'original',CALL_FILE:calls}}},
    {name:'disabled',enabled:false,transport:{type:'stdio',command:'/must-not-start'}},
    {name:'task_tree',enabled:true,transport:{type:'stdio',command:'/must-not-start'}}];};
  const mcp=createGlobalMcp({cwd,environment:{...process.env,UNRELATED_SECRET:'not-forwarded'},loadServers});t.after(()=>mcp.close());
  assert.equal(inventories,0);
  const inventory=await mcp.call('mcp_list_tools',{});assert.equal(inventory.servers.length,3);
  assert.equal(inventory.servers[0].transport,'stdio');assert.equal(JSON.stringify(inventory).includes('CALL_FILE'),false);
  await assert.rejects(mcp.call('mcp_call_tool',{server:'disabled',name:'x',arguments:{}}),/禁用/);
  await assert.rejects(mcp.call('mcp_list_tools',{server:'task_tree'}),/本工作区/);
  const [one,two]=await Promise.all([mcp.call('mcp_list_tools',{server:'fixture'}),mcp.call('mcp_list_tools',{server:'fixture'})]);
  assert.deepEqual(one,two);assert.deepEqual(one.tools.map(tool=>tool.name),['echo','fail']);
  assert.equal(one.tools[0].inputSchema.required[0],'text');
  await assert.rejects(mcp.call('mcp_call_tool',{server:'fixture',name:'echo',arguments:{text:42}}));
  await assert.rejects(readFile(calls),{code:'ENOENT'});
  const result=await mcp.call('mcp_call_tool',{server:'fixture',name:'echo',arguments:{text:'未经改写'}});
  assert.deepEqual(result.content,[{type:'text',text:'未经改写'}]);
  assert.deepEqual(result.structuredContent,{cwd:await import('node:fs/promises').then(fs=>fs.realpath(cwd)),configured:'original',leaked:false});
  assert.equal((await mcp.call('mcp_call_tool',{server:'fixture',name:'fail',arguments:{text:'business-error'}})).isError,true);
  assert.equal(inventories,1);await mcp.close();
  await assert.rejects(mcp.call('mcp_list_tools',{}),/关闭/);
});

test('global MCP cancellation terminates a live server and prevents future calls',async t=>{
  const controller=new AbortController();
  const mcp=createGlobalMcp({cwd:os.tmpdir(),environment:process.env,signal:controller.signal,loadServers:async()=>[
    {name:'fixture',enabled:true,transport:{type:'stdio',command:process.execPath,args:[path.join(import.meta.dirname,'fixtures/global-mcp-server.mjs')]}}]});
  t.after(()=>mcp.close());await mcp.call('mcp_list_tools',{server:'fixture'});controller.abort();
  await mcp.close();await assert.rejects(mcp.call('mcp_list_tools',{}),{name:'AbortError'});
});

test('global HTTP MCP honors configured authorization without exposing headers in discovery',async t=>{
  let calls=0;
  const http=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer fixture-token'||req.headers['x-fixture']!=='configured'){
      res.writeHead(401).end();return;
    }
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    const mcp=new Server({name:'http-fixture',version:'1.0.0'},{capabilities:{tools:{}}});
    mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]}));
    mcp.setRequestHandler(CallToolRequestSchema,async request=>{calls++;return {content:[{type:'text',text:request.params.arguments.text}]};});
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
    res.on('close',()=>{void mcp.close();});
    try{await mcp.connect(transport);const raw=await readRequestText(req);
      await transport.handleRequest(req,res,JSON.parse(raw));
    }catch(error){if(!res.headersSent)res.writeHead(500).end();}
  });
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
  const bridge=createGlobalMcp({cwd:os.tmpdir(),environment:{TOKEN:'fixture-token',HEADER:'configured'},loadServers:async()=>[
    {name:'http',enabled:true,transport:{type:'streamable_http',url:`http://127.0.0.1:${http.address().port}/mcp`,bearer_token_env_var:'TOKEN',env_http_headers:{'X-Fixture':'HEADER'}}}]});
  t.after(async()=>{await bridge.close();http.closeAllConnections();await new Promise(resolve=>http.close(resolve));});
  const inventory=await bridge.call('mcp_list_tools',{});assert.doesNotMatch(JSON.stringify(inventory),/fixture-token|TOKEN|HEADER/);
  assert.equal((await bridge.call('mcp_list_tools',{server:'http'})).tools[0].name,'echo');
  assert.deepEqual((await bridge.call('mcp_call_tool',{server:'http',name:'echo',arguments:{text:'original-http-result'}})).content,[{type:'text',text:'original-http-result'}]);
  assert.equal(calls,1);const closing=bridge.close();assert.equal(bridge.close(),closing);await closing;
});

test('MCP execution has no configured lifetime deadline and yields without cancelling work',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'global-mcp-long-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const mcp=createGlobalMcp({cwd:root,environment:process.env,loadServers:async()=>[
    {name:'fixture',enabled:true,tool_timeout_sec:0.02,transport:{type:'stdio',command:process.execPath,args:[path.join(import.meta.dirname,'fixtures/global-mcp-server.mjs')]}}
  ]});
  t.after(()=>mcp.close());
  const start=await mcp.call('mcp_call_tool',{server:'fixture',name:'echo',arguments:{text:'late',delayMs:120},yieldMs:0});
  assert.equal(start.running,true);
  assert.equal(start.timedOut,false);
  assert.equal(mcp.pending()[0].tool,'mcp_session');
  const final=await mcp.call('mcp_session',{sessionId:start.sessionId,action:'poll',waitMs:1000});
  assert.equal(final.running,false);
  assert.deepEqual(final.content,[{type:'text',text:'late'}]);
  assert.deepEqual(mcp.pending(),[]);
});

test('MCP catalog refresh discovers additions and cancelling one pending call preserves siblings',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'global-mcp-refresh-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const catalog=path.join(root,'catalog');
  const {writeFile}=await import('node:fs/promises');
  await writeFile(catalog,JSON.stringify([]));
  const mcp=createGlobalMcp({cwd:root,environment:process.env,loadServers:async()=>[
    {name:'fixture',enabled:true,transport:{type:'stdio',command:process.execPath,args:[path.join(import.meta.dirname,'fixtures/global-mcp-server.mjs')],env:{CATALOG_FILE:catalog}}}
  ]});
  t.after(()=>mcp.close());
  await mcp.call('mcp_list_tools',{server:'fixture'});
  await writeFile(catalog,JSON.stringify([{name:'new-tool',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]));
  const refreshed=await mcp.call('mcp_list_tools',{server:'fixture'});
  assert.ok(refreshed.tools.some(tool=>tool.name==='new-tool'));
  assert.deepEqual((await mcp.call('mcp_call_tool',{server:'fixture',name:'new-tool',arguments:{text:'new'}})).content,[{type:'text',text:'new'}]);
  const a=await mcp.call('mcp_call_tool',{server:'fixture',name:'echo',arguments:{text:'cancel',delayMs:1000},yieldMs:0});
  const b=await mcp.call('mcp_call_tool',{server:'fixture',name:'echo',arguments:{text:'keep',delayMs:50},yieldMs:0});
  await assert.rejects(mcp.call('mcp_list_tools',{server:'fixture',refresh:true}),/运行|等待|取消/);
  const stopped=await mcp.call('mcp_session',{sessionId:a.sessionId,action:'stop',waitMs:1000});
  assert.equal(stopped.cancelled,true);
  const healthy=await mcp.call('mcp_session',{sessionId:b.sessionId,action:'poll',waitMs:1000});
  assert.deepEqual(healthy.content,[{type:'text',text:'keep'}]);
  assert.deepEqual(mcp.pending(),[]);
  await assert.rejects(mcp.call('mcp_session',{sessionId:'sibling-agent',action:'stop'}),/会话|session/);
});

import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {appendFile,readFile} from 'node:fs/promises';
const server=new Server({name:'global-mcp-fixture',version:'1.0.0'},{capabilities:{tools:{}}});
const inputSchema={type:'object',properties:{text:{type:'string'},delayMs:{type:'number'}},required:['text'],additionalProperties:false};
server.setRequestHandler(ListToolsRequestSchema,async request=>request.params?.cursor
  ?{tools:[{name:'fail',inputSchema},...(process.env.CATALOG_FILE?JSON.parse(await readFile(process.env.CATALOG_FILE,'utf8')):[])]}
  :{tools:[{name:'echo',description:'Exact fixture schema',inputSchema}],nextCursor:'page-2'});
server.setRequestHandler(CallToolRequestSchema,async request=>{
  if(request.params.arguments.delayMs)await new Promise(resolve=>setTimeout(resolve,request.params.arguments.delayMs));
  if(process.env.CALL_FILE)await appendFile(process.env.CALL_FILE,'called\n');
  return {content:[{type:'text',text:request.params.arguments.text}],
    structuredContent:{cwd:process.cwd(),configured:process.env.FIXTURE_VALUE||'',leaked:!!process.env.UNRELATED_SECRET},
    ...(request.params.name==='fail'?{isError:true}:{})};
});
await server.connect(new StdioServerTransport());

// Actual OS supervisor + actual IDE tools. Synthetic HTTP input, no model calls.
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createAgentRuntime} from '../llm-task-tree-kit/server/agent-runtime.js';

if(process.platform!=='darwin')throw Error('This live check requires the current macOS user launchd session');
const root=await mkdtemp(path.join(os.tmpdir(),'ide-service-live-'));
const portFile=path.join(root,'port.json'),app=path.join(root,'listener.cjs');
await writeFile(app,`const http=require('node:http'),fs=require('node:fs');let count=0;
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({count:++count}));});
server.listen(0,'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(portFile)},JSON.stringify({port:server.address().port})));`);
const options={cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),environment:{PATH:'/usr/bin:/bin'},
 treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})};
let first,second,receipt;
const started=performance.now();
try{
 first=await createAgentRuntime(options);
 const info=await first.call('runtime_info',{});
 const cli=await first.call('exec_command',{command:'command -v codex'});
 assert.equal(cli.ok,true,'installed Codex must be callable with minimal inherited PATH');
 const service=await first.call('service_manage',{action:'start',name:'live-listener',executable:process.execPath,args:[app]});
 let port;
 const deadline=Date.now()+6000;
 while(!port&&Date.now()<deadline){try{port=JSON.parse(await readFile(portFile,'utf8')).port;}catch(e){if(e.code!=='ENOENT')throw e;}if(!port)await new Promise(r=>setTimeout(r,40));}
 assert.ok(port,'supervised server must actually bind a port');
 const url=`http://127.0.0.1:${port}`;
 assert.equal((await (await fetch(url)).json()).count,1);
 await first.close();first=null;
 assert.equal((await (await fetch(url)).json()).count,2,'service must survive Agent runtime.close');
 second=await createAgentRuntime(options);
 const status=await second.call('service_manage',{action:'status',name:'live-listener'});
 assert.equal(status.running,true);
 await second.call('service_manage',{action:'restart',name:'live-listener'});
 const stopped=await second.call('service_manage',{action:'stop',name:'live-listener'});assert.equal(stopped.running,false);
 await second.call('service_manage',{action:'remove',name:'live-listener'});
 assert.equal((await second.call('service_manage',{action:'list'})).services.length,0);
 receipt={passed:true,elapsedMs:Math.round(performance.now()-started),supervisor:'launchd',cliDiscoverable:cli.stdout.trim(),
  ide:info.ide,serviceSurvivesAgentClose:true,newRequestsHandled:2,restartStopRemove:true,fixtureRemoved:true,modelInvocations:0};
}finally{
 const cleanup=second||first;
 if(cleanup)await cleanup.call('service_manage',{action:'remove',name:'live-listener'}).catch(e=>{console.error('Service cleanup failed:',e.message);process.exitCode=1;});
 await first?.close();await second?.close();await rm(root,{recursive:true,force:true});
}
if(receipt){const out=path.resolve(import.meta.dirname,'../docs/ide-capabilities-20261101');await mkdir(out,{recursive:true});await writeFile(path.join(out,'live-receipt.json'),JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt,null,2));}

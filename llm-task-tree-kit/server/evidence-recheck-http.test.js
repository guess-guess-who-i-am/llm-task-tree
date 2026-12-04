import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {readRequestText} from './test-request-body.js';

const exec=promisify(execFile);
test('real HTTP evidence recheck calls only the selected model with the new evidence', {timeout:20000}, async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'evidence-recheck-http-'));
  let child;
  const requests=[];
  let verdict={verdict:'pass',reason:'指定提交的验收通过',findings:[{id:'shared',status:'pass',evidenceIds:['browser']}]};
  const provider=http.createServer(async(req,res)=>{
    const body=await readRequestText(req);
    requests.push(JSON.parse(body));
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(verdict)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(async()=>{
    if(child?.exitCode===null&&child?.signalCode===null){const done=once(child,'exit');child.kill();await done;}
    provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));await rm(root,{recursive:true,force:true});
  });
  const git=async(...args)=>(await exec('git',['-C',root,...args])).stdout.trim();
  await git('init','-q');await git('-c','user.name=Test','-c','user.email=test@example.test','commit','-qm','Release','--allow-empty');
  const revision=await git('rev-parse','HEAD');
  const id='review-only-fixture';
  await mkdir(path.join(root,'.task-tree-runs'));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - NEW_FIXTURE\n- Problem: 未使用的树正文 TREE_CANARY\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'.task-tree-runs',id+'.json'),JSON.stringify({id,status:'failed',objective:'HISTORICAL_CANARY',
    jobs:[{taskId:'finished',dependsOn:[],status:'completed',instruction:'WORKER_CANARY',commit:revision}],sourceTree:{id:'method'},review:{status:'pending'}}));
  const kit=path.resolve(import.meta.dirname,'..');
  child=spawn(process.execPath,[path.join(kit,'server.js')],{cwd:kit,env:{...process.env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,
    TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'no-global.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'fixture-home'),
    NO_PROXY:'127.0.0.1',MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'synthetic',MODEL_AGENT_MAIN_MODEL:'fixture',
    MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''
  },stdio:['ignore','pipe','pipe']});
  const base=await new Promise((resolve,reject)=>{
    let output='',error='';
    const timer=setTimeout(()=>reject(Error('waited for HTTP startup: '+error.slice(-1000))),10000);
    child.stderr.on('data',data=>{error+=data;});
    child.stdout.on('data',data=>{output+=data;const match=output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);
      if(match){clearTimeout(timer);resolve(match[1]);}});
    child.once('error',err=>{clearTimeout(timer);reject(err);});
    child.once('exit',code=>{clearTimeout(timer);reject(Error('service exited '+code));});
  });
  const runUrl=base+'/api/codex/parallel/'+id;
  const post=body=>fetch(runUrl+'/evidence-recheck',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const manifest={revision,criteria:[{id:'shared',requirement:'named portals share the published image'}],
    evidence:[{id:'browser',criterionId:'shared',revision,result:'passed',observation:'both named portals passed on the shared image'}]};
  const invalid=await post({...manifest,evidence:[{...manifest.evidence[0],revision:'0'.repeat(40)}]});
  assert.equal(invalid.status,400);assert.equal((await invalid.json()).code,'INVALID_REVIEW_EVIDENCE');
  assert.equal(requests.length,0);
  verdict={...verdict,findings:[{id:'shared',status:'pass',evidenceIds:['nonexistent']}]};
  const bad=(await (await post(manifest)).json()).receipt;
  assert.equal(bad.status,'blocked');assert.equal(bad.reasonCode,'REVIEW_RESPONSE_INVALID');
  verdict={verdict:'pass',reason:'指定提交的验收通过',findings:[{id:'shared',status:'pass',evidenceIds:['browser']}]};
  const good=await post(manifest);
  assert.equal(good.status,200);
  const {receipt}=await good.json();assert.equal(receipt.status,'passed');assert.equal(receipt.revision,revision);
  const status=await fetch(runUrl+'?view=progress').then(res=>res.json());
  assert.equal(status.run.status,'failed');assert.equal(status.run.jobs[0].status,'completed');assert.deepEqual(status.run.evidenceRecheck,receipt);
  assert.equal((await (await post(manifest)).json()).receipt.checkedAt,receipt.checkedAt);
  assert.equal(requests.length,2);
  for(const request of requests){
    assert.equal(request.tools,undefined);
    assert.deepEqual(request.messages.map(item=>item.role),['system','user']);
    assert.doesNotMatch(JSON.stringify(request),/CANARY/);
    assert.deepEqual(JSON.parse(request.messages[1].content),manifest);
  }
});

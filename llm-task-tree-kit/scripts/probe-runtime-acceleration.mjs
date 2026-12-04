// Read-only real global runtime probe. Never sends model/API requests or runs
// project hooks. Reports metadata and timings, not Skill content or secrets.
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createSharedAgentRuntime,sharedAgentSocket} from '../server/shared-agent-worker.js';
import {createToolImageContext} from '../server/tool-image-context.js';

const scratch=await mkdtemp(path.join(os.tmpdir(),'ide-runtime-acceleration-'));
const codexHome=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
const manifest=JSON.parse(await readFile(path.join(codexHome,'skill-registry/external-skills-manifest.json'),'utf8'));
const skillFile=path.join(manifest.rootPath,'sickn33-postgresql-optimization/SKILL.md');
const expected=await readFile(skillFile,'utf8');
const runtimes=[],times=[],start=performance.now();
const percentile=(values,p)=>[...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];
try {
  await Promise.all(Array.from({length:16},async()=>{
    const began=performance.now();
    const runtime=await createSharedAgentRuntime({cwd:scratch,codexHome});
    runtimes.push(runtime);times.push(performance.now()-began);
  }));
  assert.equal(new Set(runtimes.map(r=>r.worker.pid)).size,1);
  const readTimes=[],wave=performance.now();
  await Promise.all(Array.from({length:100},async(_,i)=>{
    const began=performance.now();
    const result=await runtimes[i%runtimes.length].call('skills_read',{name:skillFile});
    assert.equal(result.content,expected);assert.equal(result.source,'external-library');
    readTimes.push(performance.now()-began);
  }));
  const readWaveMs=performance.now()-wave;
  const discoverStart=performance.now();
  const found=await runtimes[0].call('skills_list',{query:'sickn33-postgresql-optimization'});
  assert.ok(found.skills.some(s=>s.path===skillFile));
  const discoverMs=performance.now()-discoverStart;
  const warmStart=performance.now();
  const warm=await createSharedAgentRuntime({cwd:scratch,codexHome});runtimes.push(warm);
  assert.equal(warm.worker.pid,runtimes[0].worker.pid);
  const warmMs=performance.now()-warmStart;
  const images=createToolImageContext(),image={mimeType:'image/jpeg',data:'YQ=='.repeat(280000)};
  const reference=images.remember(image,'/tmp/previous-image.jpg');
  let messages=[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,USER_ATTACHMENT'}}]},
    {role:'user',content:[{type:'text',text:'工具已读取图像 '+reference},{type:'image_url',image_url:{url:'data:image/jpeg;base64,'+image.data}}]}];
  images.track(messages[1],[reference]);
  let before=0,after=0;
  for(let i=0;i<100;i++){
    messages.push({role:'assistant',content:'已理解图像，继续当前工作',tool_calls:[{id:'work-'+i}]});
    before+=Buffer.byteLength(JSON.stringify(messages));
    after+=Buffer.byteLength(JSON.stringify(images.project(messages)));
  }
  assert.equal(images.recall(reference).image.data,image.data);
  assert.deepEqual(images.project(messages)[0],messages[0]);
  console.log(JSON.stringify({schema:'ide-runtime-acceleration/v1',at:new Date().toISOString(),
    runtimeSocket:sharedAgentSocket(codexHome),workerPid:warm.worker.pid,bridgeStarts:warm.worker.bridgeStarts,
    sessions:16,concurrentReads:100,correctReads:100,connectP50Ms:percentile(times,.5),connectP95Ms:percentile(times,.95),
    warmConnectMs:warmMs,readWaveMs,readP50Ms:percentile(readTimes,.5),readP95Ms:percentile(readTimes,.95),discoverMs,
    skillBytes:Buffer.byteLength(expected),skillSha256:createHash('sha256').update(expected).digest('hex'),
    toolImageSynthetic:{rounds:100,totalBeforeBytes:before,totalAfterBytes:after,reduction:1-after/before,exactRecall:true,userAttachmentPreserved:true},
    totalMs:performance.now()-start,modelCalls:0,hookCalls:0},null,2));
}finally{
  await Promise.all(runtimes.map(r=>r.close()));
  await rm(scratch,{recursive:true,force:true});
}

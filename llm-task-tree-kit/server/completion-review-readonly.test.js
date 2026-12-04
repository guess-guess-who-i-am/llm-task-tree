import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,symlink,mkdir,realpath} from 'node:fs/promises';
import os from 'node:os';
import {createServer} from 'node:net';
import path from 'node:path';
import {createCompletionReviewReadonly,isCompletionReviewReadTool,assertCompletionReviewReadPath} from './completion-review-readonly.js';
import {createLinuxReviewSandbox} from './linux-review-sandbox.js';

test('Linux sandbox admission proves the executable works before advertising command capability',{skip:process.platform!=='linux'},async()=>{
  const absent=await createLinuxReviewSandbox({executable:'/not-installed-test-only/bwrap'});
  assert.equal(absent.available,false);assert.equal(absent.errorCode,'ENOENT');
  assert.equal(absent.spawnCommand,undefined);
  const review=await createCompletionReviewReadonly({cwd:process.cwd()});
  try{
    assert.deepEqual(review.capability,{available:true,backend:'bubblewrap'});
    assert.ok(review.tools.some(tool=>tool.function.name==='completion_review_verify'));
  }finally{await review.close();}
});

test('Linux verification cannot reach host loopback, real source writes, credentials or host process environments',{skip:process.platform!=='linux'},async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'review-linux-isolation-'));
  await writeFile(path.join(cwd,'artifact.txt'),'original');
  await writeFile(path.join(cwd,'.env'),'FAKE_CREDENTIAL_FIXTURE');
  const server=createServer(socket=>socket.end('HOST_PRIVATE_FIXTURE'));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const review=await createCompletionReviewReadonly({cwd});
  t.after(async()=>{await review.close();await new Promise(resolve=>server.close(resolve));await rm(cwd,{recursive:true,force:true});});
  const command=`node <<'REVIEW_CHECK'
    const fs=require('node:fs'),assert=require('node:assert/strict'),net=require('node:net');
    fs.writeFileSync('build-output','ok');
    assert.throws(()=>fs.writeFileSync(${JSON.stringify(path.join(cwd,'artifact.txt'))},'bad'));
    assert.throws(()=>fs.readFileSync(${JSON.stringify(path.join(cwd,'.env'))},'utf8'));
    assert.throws(()=>fs.readFileSync('/proc/${process.pid}/environ','utf8'));
    const client=net.connect(${server.address().port},'127.0.0.1');
    client.on('connect',()=>{process.exitCode=1;client.destroy()});
    client.on('error',()=>console.log('host-isolated'));
REVIEW_CHECK`;
  const receipt=await review.call('completion_review_verify',{command,yieldMs:30000});
  assert.equal(receipt.exitCode,0,receipt.stderr);assert.match(receipt.stdout,/host-isolated/);
  assert.equal(await readFile(path.join(cwd,'artifact.txt'),'utf8'),'original');
  await assert.rejects(readFile(path.join(cwd,'build-output')),{code:'ENOENT'});
  const copy=receipt.verificationPath;
  await review.close();await assert.rejects(readFile(path.join(copy,'build-output')),{code:'ENOENT'});
});

test('Linux source snapshot skips sibling IDE workspaces while preserving the nested candidate and authorized source',{skip:process.platform!=='linux'},async t=>{
  const source=await mkdtemp(path.join(os.tmpdir(),'review-linux-source-'));
  const cwd=path.join(source,'备用/IDE分支/工作区/run/candidate');
  const sibling=path.join(source,'备用/IDE分支/工作区/other');
  await mkdir(cwd,{recursive:true});await mkdir(sibling,{recursive:true});
  await writeFile(path.join(cwd,'artifact.txt'),'candidate');
  await writeFile(path.join(sibling,'not-input.txt'),'redundant-storage');
  await writeFile(path.join(source,'fact.txt'),'source');
  const review=await createCompletionReviewReadonly({cwd,readRoots:[source]});
  t.after(async()=>{await review.close();await rm(source,{recursive:true,force:true});});
  const receipt=await review.call('completion_review_verify',{command:`cat '${cwd}/artifact.txt' '${source}/fact.txt'; test ! -e '${sibling}/not-input.txt'`,sourcePaths:[source],yieldMs:30000});
  assert.equal(receipt.exitCode,0,receipt.stderr);assert.equal(receipt.stdout,'candidatesource');
});

test('sandbox verification exposes event waits and guidance wakes without stopping the verifier',{skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'review-event-wait-'));
  const review=await createCompletionReviewReadonly({cwd});
  t.after(async()=>{await review.close();await rm(cwd,{recursive:true,force:true});});
  assert.ok(review.tools.find(tool=>tool.function.name==='completion_review_session').function.parameters.properties.action.enum.includes('wait'));
  assert.equal(review.tools.find(tool=>tool.function.name==='completion_review_session').function.parameters.properties.untilExit.type,'boolean');
  const testResult=await review.call('completion_review_verify',{command:`"${process.execPath}" -e 'console.log("start");setTimeout(()=>{console.error("assertion");process.exitCode=1},700)'`,yieldMs:0});
  const final=await review.call('completion_review_session',{sessionId:testResult.sessionId,action:'wait',untilExit:true});
  assert.equal(final.exitCode,1);assert.equal(final.stdout,'start\n');assert.equal(final.stderr,'assertion\n');
  const first=await review.call('completion_review_verify',{command:`"${process.execPath}" -e 'setInterval(()=>{},1000)'`,yieldMs:0});
  const pending=review.call('completion_review_session',{sessionId:first.sessionId,action:'wait'});
  review.interruptCommandWaits();
  const receipt=await pending;
  assert.equal(receipt.wakeReason,'guidance');assert.equal(receipt.running,true);assert.equal(receipt.cancelled,false);
  const stopped=await review.call('completion_review_session',{sessionId:first.sessionId,action:'stop'});
  assert.equal(stopped.running,false);
});

test('review tool policy fails closed, including falsely annotated arbitrary shell tools',()=>{
  for(const name of ['exec_command','exec_commands','command_session','write_file','task_tree_write','download_file','mcp_list_tools','mcp_call_tool','unknown'])
    assert.equal(isCompletionReviewReadTool({function:{name},annotations:{readOnlyHint:true}}),false,name);
  for(const name of ['read_file','view_image','skills_read','task_tree_focus','task_tree_node','task_tree_session','global_config_status'])
    assert.equal(isCompletionReviewReadTool({function:{name}}),true,name);
});

test('unsupported verifier never falls back to unrestricted command execution',async()=>{
  const review=await createCompletionReviewReadonly({cwd:process.cwd(),platform:'unsupported'});
  assert.deepEqual(review.tools,[],'unsupported OS must not advertise commands that always fail');
  try{await assert.rejects(review.call('completion_review_verify',{command:'echo unsafe'}),{code:'REVIEW_SANDBOX_UNAVAILABLE'});}
  finally{await review.close();}
});

test('one credential policy blocks nested gcloud, filename credentials and receipt-path forgery without real secrets',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'review-fake-credentials-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const names=['.config/gcloud/application_default_credentials.json','application_default_credentials.json','.netrc','.npmrc','.env',
    '.aws/config','.kube/config','Library/Keychains/example.keychain'];
  for(const name of names){
    const file=path.join(cwd,name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'fake-fixture-only');
    await assert.rejects(assertCompletionReviewReadPath(cwd,name,{receiptPaths:[file]}),{code:'REVIEW_CREDENTIAL_READ_DENIED'},name);
  }
});

test('native review reads need candidate or host-authorized source roots; symlinks cannot widen them',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'review-source-roots-'));
  const candidate=path.join(base,'candidate'),source=path.join(base,'source'),outside=path.join(base,'unrelated');
  t.after(()=>rm(base,{recursive:true,force:true}));
  for(const dir of [candidate,source,outside]){await mkdir(dir);await writeFile(path.join(dir,'fact.txt'),'fixture');}
  await assertCompletionReviewReadPath(candidate,'fact.txt');
  await assert.rejects(assertCompletionReviewReadPath(candidate,path.join(source,'fact.txt')),{code:'REVIEW_READ_OUT_OF_SCOPE'});
  await assertCompletionReviewReadPath(candidate,path.join(source,'fact.txt'),{readRoots:[source]});
  await symlink(path.join(outside,'fact.txt'),path.join(candidate,'escape.txt'));
  await assert.rejects(assertCompletionReviewReadPath(candidate,'escape.txt',{readRoots:[source]}),{code:'REVIEW_READ_OUT_OF_SCOPE'});
});

test('only exact host output archives can cross source roots; receipt exceptions never override credentials',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'review-receipt-policy-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const cwd=path.join(base,'candidate'),archive=path.join(base,'.codex/task-tree-tool-output/command-test');
  await mkdir(cwd);await mkdir(archive,{recursive:true});
  const stdout=path.join(archive,'stdout.txt'),fake=path.join(base,'arbitrary.txt'),secret=path.join(archive,'.env');
  for(const file of [stdout,fake,secret])await writeFile(file,'fixture-only');
  await assertCompletionReviewReadPath(cwd,stdout,{receiptPaths:[await realpath(stdout)]});
  await assert.rejects(assertCompletionReviewReadPath(cwd,fake,{receiptPaths:[fake]}),{code:'REVIEW_READ_OUT_OF_SCOPE'});
  await assert.rejects(assertCompletionReviewReadPath(cwd,secret,{receiptPaths:[secret]}),{code:'REVIEW_CREDENTIAL_READ_DENIED'});
  await symlink(secret,path.join(archive,'stderr.txt'));
  await assert.rejects(assertCompletionReviewReadPath(cwd,path.join(archive,'stderr.txt'),{receiptPaths:[secret]}),{code:'REVIEW_CREDENTIAL_READ_DENIED'});
});

test('OS verifier uses the same nested credential policy and grants only host-authorized neighboring source roots', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'review-os-sources-'));
  const cwd=path.join(base,'candidate'),source=path.join(base,'source'),outside=path.join(base,'outside');
  for(const dir of [cwd,source,outside]){await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'fact.txt'),'source fact');}
  const credentials=['.config/gcloud/benign-name.json','application_default_credentials.json','.netrc','.npmrc','AUTH.JSON'];
  for(const name of credentials){const file=path.join(cwd,name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'FAKE_SECRET_FIXTURE');}
  const scoped=await createCompletionReviewReadonly({cwd,readRoots:[source]});
  const isolated=await createCompletionReviewReadonly({cwd});
  t.after(async()=>{await scoped.close();await isolated.close();await rm(base,{recursive:true,force:true});});
  const invoke=(review,file,sourcePaths)=>review.call('completion_review_verify',{command:`cat '${file}'`,...(sourcePaths?{sourcePaths}:{}),testWorkspace:false,yieldMs:30000});
  assert.equal((await invoke(scoped,path.join(source,'fact.txt'),[path.join(source,'fact.txt')])).exitCode,0);
  assert.notEqual((await invoke(isolated,path.join(source,'fact.txt'))).exitCode,0);
  assert.notEqual((await invoke(scoped,path.join(outside,'fact.txt'))).exitCode,0);
  for(const file of credentials){const receipt=await invoke(scoped,file);assert.notEqual(receipt.exitCode,0,file);assert.doesNotMatch(receipt.stdout,/FAKE_SECRET_FIXTURE/);}
});

test('real OS verifier independently checks, but cannot repair files, read credentials, escape symlinks, or use network', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'review-readonly-test-'));
  const outside=await mkdtemp(path.join(os.tmpdir(),'review-outside-test-'));
  await writeFile(path.join(cwd,'artifact.txt'),'existing');
  await writeFile(path.join(cwd,'.env'),'SECRET_TEST_VALUE');
  await writeFile(path.join(cwd,'verify.test.cjs'),'require("node:test")("candidate is intact",()=>require("node:assert").equal(require("node:fs").readFileSync("artifact.txt","utf8"),"existing"));');
  await symlink(path.join(outside,'escape.txt'),path.join(cwd,'escape'));
  await symlink(path.join(cwd,'.env'),path.join(cwd,'innocent-name.txt'));
  await assert.rejects(assertCompletionReviewReadPath(cwd,'innocent-name.txt'),{code:'REVIEW_CREDENTIAL_READ_DENIED'});
  const review=await createCompletionReviewReadonly({cwd,environment:{SECRET_TEST_VALUE:'must-not-inherit'}});
  t.after(async()=>{await review.close();await rm(cwd,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});});
  const invoke=async command=>{
    let receipt=await review.call('completion_review_verify',{command,testWorkspace:false,yieldMs:30000});
    while(receipt.running)receipt=await review.call('completion_review_session',{sessionId:receipt.sessionId,action:'poll',waitMs:30000});
    return receipt;
  };
  const pass=await invoke('test "$(cat artifact.txt)" = existing && echo ignored > /dev/null && echo "$SECRET_TEST_VALUE" && echo ok > "$TMPDIR/check.txt" && cat "$TMPDIR/check.txt"');
  assert.equal(pass.exitCode,0,pass.stderr);assert.equal(pass.stdout,'\nok\n');
  const node=await invoke('node -e \'require("node:assert").equal(require("node:fs").readFileSync("artifact.txt","utf8"),"existing");console.log("independent assertion passed")\'');
  assert.equal(node.exitCode,0,node.stderr);assert.match(node.stdout,/independent assertion passed/);
  const testRun=await invoke('node --test verify.test.cjs');
  assert.equal(testRun.exitCode,0,testRun.stderr);assert.match(testRun.stdout,/(?:pass 1|✔ candidate is intact)/);
  for(const command of ['echo repaired > artifact.txt','rm artifact.txt','echo escape > escape','cat .env','cat innocent-name.txt',
    'ln -s "$PWD/artifact.txt" "$TMPDIR/link" && echo repair > "$TMPDIR/link"',
    'ln artifact.txt "$TMPDIR/hard" && echo repair > "$TMPDIR/hard"','curl --connect-timeout 1 http://127.0.0.1:1']){
    const result=await invoke(command);assert.notEqual(result.exitCode,0,command);assert.doesNotMatch(result.stdout,/SECRET_TEST_VALUE/);
  }
  assert.equal(await readFile(path.join(cwd,'artifact.txt'),'utf8'),'existing');
  await assert.rejects(readFile(path.join(outside,'escape.txt')),{code:'ENOENT'});
});

test('sandbox verification sessions remain isolated and user cancellation kills the command tree', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const controller=new AbortController();
  const cwd=await mkdtemp(path.join(os.tmpdir(),'review-cancellation-fixture-'));
  const review=await createCompletionReviewReadonly({cwd,signal:controller.signal});
  const sibling=await createCompletionReviewReadonly({cwd});
  t.after(async()=>{await review.close();await sibling.close();await rm(cwd,{recursive:true,force:true});});
  const running=await review.call('completion_review_verify',{command:'node -e \'setTimeout(()=>{},60000)\'',yieldMs:0});
  assert.equal(running.running,true);
  await assert.rejects(sibling.call('completion_review_session',{sessionId:running.sessionId,action:'stop'}),/找不到/);
  controller.abort();
  const stopped=await review.call('completion_review_session',{sessionId:running.sessionId,action:'poll',waitMs:30000});
  assert.equal(stopped.running,false);assert.equal(stopped.cancelled,true);assert.equal(stopped.ok,false);
});


test('native reads include only this review host-created test copies', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'review-copy-reads-'));
  const outside=await mkdtemp(path.join(os.tmpdir(),'review-copy-outside-'));
  await writeFile(path.join(outside,'private.txt'),'unrelated fixture');
  const review=await createCompletionReviewReadonly({cwd}),sibling=await createCompletionReviewReadonly({cwd});
  t.after(async()=>{await review.close();await sibling.close();await rm(cwd,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});});
  const receipt=await review.call('completion_review_verify',{command:'mkdir -p outputs && echo verified > outputs/report.txt',testWorkspace:true,yieldMs:30000});
  assert.equal(receipt.exitCode,0,receipt.stderr);
  const artifact=path.join(receipt.verificationPath,'outputs/report.txt');
  await assertCompletionReviewReadPath(cwd,artifact,{readRoots:review.readRoots()});
  assert.match(await readFile(artifact,'utf8'),/verified/);
  await assert.rejects(assertCompletionReviewReadPath(cwd,artifact,{readRoots:sibling.readRoots()}),{code:'REVIEW_READ_OUT_OF_SCOPE'});
  await symlink(path.join(outside,'private.txt'),path.join(receipt.verificationPath,'escape.txt'));
  await assert.rejects(assertCompletionReviewReadPath(cwd,path.join(receipt.verificationPath,'escape.txt'),{readRoots:review.readRoots()}),{code:'REVIEW_READ_OUT_OF_SCOPE'});
  await writeFile(path.join(receipt.verificationPath,'.env'),'fake fixture');
  await assert.rejects(assertCompletionReviewReadPath(cwd,path.join(receipt.verificationPath,'.env'),{readRoots:review.readRoots()}),{code:'REVIEW_CREDENTIAL_READ_DENIED'});
  await assert.rejects(readFile(path.join(cwd,'outputs/report.txt')),{code:'ENOENT'});
});


test('verification defaults to a writable disposable workspace and loopback without another model correction', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'review-default-test-copy-'));
  await writeFile(path.join(cwd,'artifact.txt'),'original');
  const socket=createServer();await new Promise(resolve=>socket.listen(path.join(cwd,'active.sock'),resolve));
  const review=await createCompletionReviewReadonly({cwd});
  t.after(async()=>{await review.close();await new Promise(resolve=>socket.close(resolve));await rm(cwd,{recursive:true,force:true});});
  const command=`node -e 'const fs=require("node:fs");fs.mkdirSync("cache");fs.writeFileSync("cache/result","ok");const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log("verified");s.close()})'`;
  const result=await review.call('completion_review_verify',{command,yieldMs:30000});
  assert.equal(result.exitCode,0,result.stderr);assert.equal(result.workspaceKind,'test-copy');
  assert.match(result.stdout,/verified/);
  assert.equal(await readFile(path.join(cwd,'artifact.txt'),'utf8'),'original');
  await assert.rejects(readFile(path.join(cwd,'cache/result')),{code:'ENOENT'});
  const original=await review.call('completion_review_verify',{command:'cat artifact.txt',testWorkspace:false,yieldMs:30000});
  assert.equal(original.exitCode,0);assert.equal(original.workspaceKind,process.platform==='linux'?'readonly-copy':undefined);
});


test('verification prepares only explicitly requested source paths and preserves native source reads', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'review-demand-source-'));
  const cwd=path.join(base,'candidate'),source=path.join(base,'source'),outside=path.join(base,'outside');
  for(const dir of [cwd,source,outside])await mkdir(dir);
  await writeFile(path.join(cwd,'artifact.txt'),'candidate');
  await writeFile(path.join(source,'needed.txt'),'source');
  await writeFile(path.join(source,'unrelated-build.txt'),'not-needed');
  await writeFile(path.join(outside,'fact.txt'),'outside');
  const review=await createCompletionReviewReadonly({cwd,readRoots:[source]});
  t.after(async()=>{await review.close();await rm(base,{recursive:true,force:true});});
  await assertCompletionReviewReadPath(cwd,path.join(source,'needed.txt'),{readRoots:[source]});
  const absent=await review.call('completion_review_verify',{command:`! cat '${source}/needed.txt' >/dev/null 2>&1 && cat artifact.txt`,yieldMs:30000});
  assert.equal(absent.exitCode,0,'source access alone must not trigger whole-source preparation: '+absent.stderr);
  const selected=await review.call('completion_review_verify',{sourcePaths:[path.join(source,'needed.txt')],
    command:`cat '${source}/needed.txt'; ! cat '${source}/unrelated-build.txt' >/dev/null 2>&1`,yieldMs:30000});
  assert.equal(selected.exitCode,0,selected.stderr);assert.equal(selected.stdout,'source');
  await assert.rejects(review.call('completion_review_verify',{sourcePaths:[outside],command:'true'}),{code:'REVIEW_READ_OUT_OF_SCOPE'});
});

test('batch verification forwards source paths to each real child without sharing them',async()=>{
  const {commandBatchCalls}=await import('./parallel-command-tool.js');
  const calls=commandBatchCalls('b',[{id:'a',command:'cat fact',sourcePaths:['/source/fact']},{id:'b',command:'node --test'}],'completion_review_verify');
  assert.deepEqual(JSON.parse(calls[0].function.arguments).sourcePaths,['/source/fact']);
  assert.equal('sourcePaths' in JSON.parse(calls[1].function.arguments),false);
});

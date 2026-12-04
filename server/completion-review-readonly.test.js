import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,symlink,mkdir,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCompletionReviewReadonly,isCompletionReviewReadTool,assertCompletionReviewReadPath} from './completion-review-readonly.js';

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

test('OS verifier uses the same nested credential policy and grants only host-authorized neighboring source roots', {skip:process.platform!=='darwin'},async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'review-os-sources-'));
  const cwd=path.join(base,'candidate'),source=path.join(base,'source'),outside=path.join(base,'outside');
  for(const dir of [cwd,source,outside]){await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'fact.txt'),'source fact');}
  const credentials=['.config/gcloud/benign-name.json','application_default_credentials.json','.netrc','.npmrc','AUTH.JSON'];
  for(const name of credentials){const file=path.join(cwd,name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'FAKE_SECRET_FIXTURE');}
  const scoped=await createCompletionReviewReadonly({cwd,readRoots:[source]});
  const isolated=await createCompletionReviewReadonly({cwd});
  t.after(async()=>{await scoped.close();await isolated.close();await rm(base,{recursive:true,force:true});});
  const invoke=(review,file)=>review.call('completion_review_verify',{command:`cat '${file}'`,yieldMs:30000});
  assert.equal((await invoke(scoped,path.join(source,'fact.txt'))).exitCode,0);
  assert.notEqual((await invoke(isolated,path.join(source,'fact.txt'))).exitCode,0);
  assert.notEqual((await invoke(scoped,path.join(outside,'fact.txt'))).exitCode,0);
  for(const file of credentials){const receipt=await invoke(scoped,file);assert.notEqual(receipt.exitCode,0,file);assert.doesNotMatch(receipt.stdout,/FAKE_SECRET_FIXTURE/);}
});

test('real macOS verifier independently checks, but cannot repair files, read credentials, escape symlinks, or use network', {skip:process.platform!=='darwin'},async t=>{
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
    let receipt=await review.call('completion_review_verify',{command,yieldMs:30000});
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

test('sandbox verification sessions remain isolated and user cancellation kills the command tree', {skip:process.platform!=='darwin'},async t=>{
  const controller=new AbortController();
  const review=await createCompletionReviewReadonly({cwd:process.cwd(),signal:controller.signal});
  const sibling=await createCompletionReviewReadonly({cwd:process.cwd()});
  t.after(async()=>{await review.close();await sibling.close();});
  const running=await review.call('completion_review_verify',{command:'node -e \'setTimeout(()=>{},60000)\'',yieldMs:0});
  assert.equal(running.running,true);
  await assert.rejects(sibling.call('completion_review_session',{sessionId:running.sessionId,action:'stop'}),/找不到/);
  controller.abort();
  const stopped=await review.call('completion_review_session',{sessionId:running.sessionId,action:'poll',waitMs:30000});
  assert.equal(stopped.running,false);assert.equal(stopped.cancelled,true);assert.equal(stopped.ok,false);
});

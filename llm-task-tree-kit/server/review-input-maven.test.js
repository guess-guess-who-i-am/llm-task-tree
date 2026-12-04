import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {captureReviewInputs,materializeReviewInputs} from './review-input-materials.js';

const modulePath='h6dp-main/ctms-java';
const sourcePath=`${modulePath}/src/main/java/com/h6dp/project/common/controller/UserProjectManageController.java`;
const classPath=`${modulePath}/target/classes/com/h6dp/project/common/controller/UserProjectManageController.class`;
const pom='<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>app</artifactId><version>1</version><build><resources><resource><directory>src/main/resources</directory></resource></resources></build></project>';
async function put(root,file,bytes){await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),bytes);}
async function fixture(t){
 const base=await mkdtemp(path.join(os.tmpdir(),'review-maven-input-'));t.after(()=>rm(base,{recursive:true,force:true}));
 const sourceRoot=path.join(base,'source'),candidatePath=path.join(base,'candidate'),snapshotRoot=path.join(base,'snapshots');
 await Promise.all([sourceRoot,candidatePath].map(p=>mkdir(p)));
 return {base,sourceRoot,candidatePath,snapshotRoot};
}
async function buildProject(root){
 await put(root,'h6dp-main/pom.xml',pom);
 await put(root,`${modulePath}/pom.xml`,pom.replace('<modelVersion>','<parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><modelVersion>'));
 await put(root,sourcePath,'package com.h6dp.project.common.controller; class UserProjectManageController {}');
}
async function legacyReceipt(f,files){
 const snapshotRoot=path.join(f.base,'legacy');await mkdir(path.join(snapshotRoot,'blobs'),{recursive:true});
 const entries=[];
 for(const [file,bytes]of Object.entries(files)){
  const sha256=createHash('sha256').update(bytes).digest('hex');await put(snapshotRoot,`blobs/${sha256}`,bytes);
  entries.push({path:file,sha256,bytes:Buffer.byteLength(bytes),executable:false});
 }
 const manifestPath=path.join(snapshotRoot,'manifest.json');
 await writeFile(manifestPath,JSON.stringify({schema:1,paths:[modulePath],files:entries,directories:[]}));
 return {schema:1,sourceRoot:f.sourceRoot,snapshotRoot,manifestPath,paths:[modulePath],registered:true,fileCount:entries.length};
}

test('capture omits proven Maven compiler output and preserves unrelated binaries in target and dist',async t=>{
 const f=await fixture(t);await buildProject(f.sourceRoot);
 await put(f.sourceRoot,classPath,'old compiled bytes');
 const nested=classPath.replace('.class','$1.class');await put(f.sourceRoot,nested,'anonymous class');
 const external=`${modulePath}/target/classes/vendor/External.class`;
 const delivery=`${modulePath}/dist/release.bin`;
 await put(f.sourceRoot,external,'irreplaceable external bytecode');await put(f.sourceRoot,delivery,'user delivery');
 const receipt=await captureReviewInputs({...f,paths:['h6dp-main']});
 const manifest=JSON.parse(await readFile(receipt.manifestPath,'utf8'));
 assert.ok(!manifest.files.some(file=>[classPath,nested].includes(file.path)),'compiler output must not become immutable inputs');
 assert.ok(manifest.files.some(file=>file.path===external));assert.ok(manifest.files.some(file=>file.path===delivery));
 assert.equal(await readFile(path.join(f.sourceRoot,classPath),'utf8'),'old compiled bytes');
 assert.deepEqual(receipt.generatedArtifacts.map(item=>item.path).sort(),[classPath,nested].sort());
 assert.equal(receipt.generatedArtifacts[0].pomPath,`${modulePath}/pom.xml`);
 assert.equal(receipt.generatedArtifacts[0].sourcePath,sourcePath);
 const restored=await materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]});
 assert.ok(restored.copiedPaths.includes(external));assert.ok(restored.copiedPaths.includes(delivery));
 assert.equal(await readFile(path.join(f.candidatePath,external),'utf8'),'irreplaceable external bytecode');
 assert.equal((await stat(path.join(f.candidatePath,external))).mode&0o222,0);
 await assert.rejects(readFile(path.join(f.candidatePath,classPath)),{code:'ENOENT'});
});

test('legacy Maven class snapshots do not collide with rebuilt candidates or replace missing build output',async t=>{
 const f=await fixture(t);await buildProject(f.candidatePath);
 await put(f.candidatePath,classPath,'new compiled bytes');
 const nested=classPath.replace('.class','$Inner.class');
 const receipt=await legacyReceipt(f,{[classPath]:'old compiled bytes',[nested]:'old inner class'});
 await rm(f.sourceRoot,{recursive:true,force:true});
 const manifestBefore=await readFile(receipt.manifestPath,'utf8');
 const result=await materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]});
 assert.equal(await readFile(path.join(f.candidatePath,classPath),'utf8'),'new compiled bytes');
 assert.notEqual((await stat(path.join(f.candidatePath,classPath))).mode&0o222,0);
 await assert.rejects(readFile(path.join(f.candidatePath,nested)),{code:'ENOENT'});
 assert.deepEqual(result.copiedPaths,[]);assert.equal(result.fileCount,0);
 assert.match(result.prompt,/Maven/);assert.match(result.prompt,/重新编译/);
 assert.equal(await readFile(receipt.manifestPath,'utf8'),manifestBefore);
 assert.deepEqual(result.sources[0].generatedArtifacts.map(item=>item.path),[classPath,nested]);
});

test('legacy receipts with distinct generated bytes skip only proven classes and still reject real input collisions before copying',async t=>{
 const f=await fixture(t);await buildProject(f.candidatePath);
 const input=`${modulePath}/target/vendor.jar`;
 const one=await legacyReceipt(f,{[classPath]:'first',[input]:'first external input'});
 const copied=path.join(f.base,'second-manifest.json');
 const m=JSON.parse(await readFile(one.manifestPath,'utf8'));
 for(const file of m.files){const bytes=`different ${file.path}`;file.sha256=createHash('sha256').update(bytes).digest('hex');await put(one.snapshotRoot,`blobs/${file.sha256}`,bytes);}
 await writeFile(copied,JSON.stringify(m));
 await assert.rejects(materializeReviewInputs({candidatePath:f.candidatePath,receipts:[one,{...one,manifestPath:copied}]}),{code:'REVIEW_INPUT_COLLISION',file:input});
 await assert.rejects(readFile(path.join(f.candidatePath,input)),{code:'ENOENT'});
});

test('target name or pom alone does not establish rebuildability of external classes',async t=>{
 for(const evidence of ['none','pom-only','source-only','custom-output']){
  const f=await fixture(t);
  if(evidence!=='source-only'&&evidence!=='none')await put(f.candidatePath,`${modulePath}/pom.xml`,evidence==='custom-output'?pom.replace('<build>','<build><outputDirectory>build/classes</outputDirectory>'):pom);
  if(evidence==='source-only'||evidence==='custom-output')await put(f.candidatePath,sourcePath,'class UserProjectManageController {}');
  const receipt=await legacyReceipt(f,{[classPath]:'external bytes'});
  await put(f.candidatePath,classPath,'existing user bytes');
  await assert.rejects(materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]}),{code:'REVIEW_INPUT_COLLISION',file:classPath},evidence);
  assert.equal(await readFile(path.join(f.candidatePath,classPath),'utf8'),'existing user bytes');
 }
});

test('symbolic source evidence cannot classify an external binary as reproducible',async t=>{
 const f=await fixture(t);await put(f.candidatePath,`${modulePath}/pom.xml`,pom);
 const {symlink}=await import('node:fs/promises');await put(f.base,'outside.java','class UserProjectManageController {}');
 await mkdir(path.dirname(path.join(f.candidatePath,sourcePath)),{recursive:true});await symlink(path.join(f.base,'outside.java'),path.join(f.candidatePath,sourcePath));
 const receipt=await legacyReceipt(f,{[classPath]:'external bytes'});
 await put(f.candidatePath,classPath,'existing bytes');
 await assert.rejects(materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]}),{code:'REVIEW_INPUT_COLLISION',file:classPath});
});

test('cleaned Maven class output is a rebuild target rather than a missing external input',async t=>{
 const f=await fixture(t);await buildProject(f.sourceRoot);
 const receipt=await captureReviewInputs({...f,paths:['h6dp-main',classPath]});
 assert.equal(receipt.fileCount,3);assert.deepEqual(receipt.omittedArtifacts,[classPath]);
});

test('a local parent POM that redirects compiler output prevents default-layout omission',async t=>{
 const f=await fixture(t);await buildProject(f.candidatePath);
 await put(f.candidatePath,`${modulePath}/pom.xml`,pom.replace('<modelVersion>','<parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><modelVersion>'));
 await put(f.candidatePath,'h6dp-main/pom.xml',pom.replace('<build>','<build><outputDirectory>release/classes</outputDirectory>'));
 const receipt=await legacyReceipt(f,{[classPath]:'external bytes'});await put(f.candidatePath,classPath,'candidate input');
 await assert.rejects(materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]}),{code:'REVIEW_INPUT_COLLISION',file:classPath});
});

test('unresolved Maven inheritance does not establish default compiler output ownership',async t=>{
 for(const reference of ['<relativePath/>','<relativePath>missing/pom.xml</relativePath>']){
  const f=await fixture(t);await buildProject(f.candidatePath);
  await put(f.candidatePath,`${modulePath}/pom.xml`,pom.replace('<modelVersion>',`<parent><groupId>external</groupId><artifactId>unknown</artifactId><version>1</version>${reference}</parent><modelVersion>`));
  const receipt=await legacyReceipt(f,{[classPath]:'external input'});await put(f.candidatePath,classPath,'candidate bytes');
  await assert.rejects(materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]}),{code:'REVIEW_INPUT_COLLISION',file:classPath});
 }
});

test('a class-only selection retains its sole recoverable input when rebuild sources will not be handed off',async t=>{
 const f=await fixture(t);await buildProject(f.sourceRoot);await put(f.sourceRoot,classPath,'only recoverable bytes');
 const receipt=await captureReviewInputs({...f,paths:[classPath]});
 await rm(f.sourceRoot,{recursive:true,force:true});
 const result=await materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]});
 assert.equal(await readFile(path.join(f.candidatePath,classPath),'utf8'),'only recoverable bytes');
 assert.deepEqual(result.copiedPaths,[classPath]);
 assert.equal(receipt.fileCount,1);
});

test('legacy compiler outputs are classified using verified incoming source and POM before the overlay writes',async t=>{
 const f=await fixture(t);await buildProject(f.sourceRoot);
 const receipt=await legacyReceipt(f,{[classPath]:'stale bytecode',
  'h6dp-main/pom.xml':pom,[`${modulePath}/pom.xml`]:pom,[sourcePath]:'class UserProjectManageController {}'});
 await put(f.candidatePath,classPath,'rebuilt bytecode');
 const result=await materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]});
 assert.equal(await readFile(path.join(f.candidatePath,classPath),'utf8'),'rebuilt bytecode');
 assert.ok(result.copiedPaths.includes(sourcePath));
 assert.equal(result.sources[0].generatedArtifacts[0].path,classPath);
});

test('inherited Maven resource copies are rebuildable but unknown target XML remains a protected input',async t=>{
 const f=await fixture(t);await buildProject(f.candidatePath);
 const parent=pom.replace('<directory>src/main/resources</directory>','<directory>src/main/java</directory><includes><include>**/*.xml</include></includes>');
 await put(f.candidatePath,'h6dp-main/pom.xml',parent);
 await put(f.candidatePath,`${modulePath}/pom.xml`,pom.replace(/<build>.*<\/build>/,'')
  .replace('<modelVersion>','<parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><modelVersion>'));
 const output=`${modulePath}/target/classes/com/h6dp/dao/BillDAO.xml`,source=`${modulePath}/src/main/java/com/h6dp/dao/BillDAO.xml`;
 await put(f.candidatePath,source,'mapper source');await put(f.candidatePath,output,'new resource');
 const receipt=await legacyReceipt(f,{[output]:'old resource'});
 const result=await materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]});
 assert.equal(await readFile(path.join(f.candidatePath,output),'utf8'),'new resource');
 assert.equal(result.sources[0].generatedArtifacts[0].kind,'maven-resource');
 await rm(path.join(f.candidatePath,source));
 await assert.rejects(materializeReviewInputs({candidatePath:f.candidatePath,receipts:[receipt]}),{code:'REVIEW_INPUT_COLLISION',file:output});
});


test('new ignored compiler outputs remain rebuildable caches while new authored outputs remain products',async t=>{
 const f=await fixture(t);await buildProject(f.sourceRoot);
 await put(f.sourceRoot,'.gitignore','h6dp-main/\n');
 const {createGitWorkspaceManager}=await import('./parallel-worktree.js');
 const workspace=createGitWorkspaceManager({projectRoot:f.sourceRoot});
 const state=await workspace.prepare('generated-products');
 const inputs=await workspace.captureReviewInputs(f.sourceRoot,{paths:['h6dp-main']});
 const worker=await workspace.createWorker('generated-products','worker',state.snapshotCommit);
 await workspace.materializeReviewInputs(worker,[inputs],{register:true});
 await put(worker,classPath,'fresh bytecode');
 const delivery=`${modulePath}/dist/user-report.txt`;
 await put(worker,delivery,'authored report');
 const changed=await workspace.inspectChanges(worker,state.snapshotCommit);
 assert.ok(!changed.changedFiles.includes(classPath),'recompilation must not flood product commits');
 assert.ok(changed.changedFiles.includes(delivery),'authored delivery must survive inherited directory registration');
});

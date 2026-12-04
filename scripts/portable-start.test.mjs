import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,copyFile,symlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {restorePayload,bindProfile,run,codexBinary,archiveFiles} from './portable-start.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'portable ide '));t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(path.join(root,'.portable/payload'),{recursive:true});return root;}
test('multipart payload restores byte-identical content in another directory and does not replay later',async t=>{
 const root=await fixture(t);await mkdir(path.join(root,'input'));
 await writeFile(path.join(root,'input/中文.txt'),'完整成果');
 await archiveFiles(path.join(root,'data.tar.gz'),path.join(root,'input'),['中文.txt']);
 const data=await readFile(path.join(root,'data.tar.gz')),parts=[];
 for(let i=0;i<data.length;i+=17){const bytes=data.subarray(i,i+17),name=`part-${String(parts.length).padStart(4,'0')}`;await writeFile(path.join(root,'.portable/payload',name),bytes);parts.push({name,sha256:sha(bytes)});}
 await writeFile(path.join(root,'.portable/payload.json'),JSON.stringify({parts,sha256:sha(data)}));
 await restorePayload(root);assert.equal(await readFile(path.join(root,'中文.txt'),'utf8'),'完整成果');
 await writeFile(path.join(root,'中文.txt'),'用户修改');await restorePayload(root);
 assert.equal(await readFile(path.join(root,'中文.txt'),'utf8'),'用户修改');
});
test('damaged or traversing payload is rejected before extraction',async t=>{
 const root=await fixture(t);await writeFile(path.join(root,'.portable/payload/part-0000'),'bad');
 const file=path.join(root,'.portable/payload.json');
 await writeFile(file,JSON.stringify({parts:[{name:'part-0000',sha256:sha('good')}]}));
 await assert.rejects(restorePayload(root),/checksum/);
 await writeFile(file,JSON.stringify({parts:[{name:'../outside',sha256:''}]}));
 await assert.rejects(restorePayload(root),/Invalid payload/);
});
test('profile rebinding preserves original resource bodies and supports paths with spaces',async t=>{
 const root=await fixture(t),profile=path.join(root,'.portable/profile');await mkdir(profile);
 await writeFile(path.join(profile,'original.md'),'原始角色');
 await writeFile(path.join(profile,'path-templates.json'),JSON.stringify({
  'skill-registry/resource-modules.json':JSON.stringify({modules:[{path:'__PORTABLE_CODEX_ROOT__/resource-packages/demo/MODULE.md'}]}),
  'resource-adapters/demo/MODULE.md':'Read __PORTABLE_SKILL_ROOT__/demo/SKILL.md'}));
 assert.equal(await bindProfile(root),profile);
 const data=JSON.parse(await readFile(path.join(profile,'skill-registry/resource-modules.json'),'utf8'));
 assert.equal(data.modules[0].path,profile+'/resource-packages/demo/MODULE.md');
 assert.equal(await readFile(path.join(profile,'original.md'),'utf8'),'原始角色');
 await writeFile(path.join(profile,'resource-adapters/demo/MODULE.md'),'用户后续补充');
 await bindProfile(root);assert.equal(await readFile(path.join(profile,'resource-adapters/demo/MODULE.md'),'utf8'),'用户后续补充');
 await writeFile(path.join(profile,'path-templates.json'),JSON.stringify({'../outside':'bad'}));
 await assert.rejects(bindProfile(root),/Invalid portable/);
});
test('resolves actual native Codex binary instead of a Windows shell shim',async t=>{
 const root=await fixture(t),cpu={arm64:'aarch64',x64:'x86_64'}[process.arch],suffix={darwin:'apple-darwin',linux:'unknown-linux-musl',win32:'pc-windows-msvc'}[process.platform];
 const bin=path.join(root,`node_modules/@openai/codex-${process.platform}-${process.arch}/vendor/${cpu}-${suffix}/bin`);await mkdir(bin,{recursive:true});
 const file=path.join(bin,process.platform==='win32'?'codex.exe':'codex');await writeFile(file,'native');
 assert.equal(await codexBinary(root),file);
});
test('CLI starts when the user opens the IDE through a linked folder',async t=>{
 const root=await fixture(t);await mkdir(path.join(root,'scripts'));
 await copyFile(new URL('./portable-start.mjs',import.meta.url),path.join(root,'scripts/portable-start.mjs'));
 await mkdir(path.join(root,'input'));await writeFile(path.join(root,'input/result.txt'),'restored through link');
 await archiveFiles(path.join(root,'data.tar.gz'),path.join(root,'input'),['result.txt']);
 const bytes=await readFile(path.join(root,'data.tar.gz'));await writeFile(path.join(root,'.portable/payload/part-0000'),bytes);
 await writeFile(path.join(root,'.portable/payload.json'),JSON.stringify({parts:[{name:'part-0000',sha256:sha(bytes)}],sha256:sha(bytes)}));
 const alias=root+'-shortcut';await symlink(root,alias,process.platform==='win32'?'junction':'dir');t.after(()=>rm(alias,{force:true}));
 await run(process.execPath,[path.join(alias,'scripts/portable-start.mjs'),'--restore-only']);
 assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'restored through link');
});

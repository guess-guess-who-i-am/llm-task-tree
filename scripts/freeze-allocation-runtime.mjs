import {cp,mkdir,symlink,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {runtimeRevision} from '../llm-task-tree-kit/server/runtime-revision.js';

const root=path.resolve(import.meta.dirname,'..');
const target=path.resolve(process.argv[2]);
const source=path.join(root,'llm-task-tree-kit');
await mkdir(target,{recursive:false});
const before=await runtimeRevision(source);
await Promise.all(['server','public','scripts','templates','server.js','package.json','package-lock.json','AGENTS.task-tree.md','AGENTS.node-writing.md'].map(file=>
 cp(path.join(source,file),path.join(target,file),{recursive:true,filter:p=>!p.includes('/node_modules/')&&!/\.test\.[cm]?js$/.test(p)})));
await symlink(path.join(source,'node_modules'),path.join(target,'node_modules'),'dir');
const after=await runtimeRevision(source),revision=await runtimeRevision(target);
if(before!==after||before!==revision)throw Error('运行时冻结期间源码发生变化，或副本不一致；不启动付费样本');
const receipt={source,target,revision,createdAt:new Date().toISOString(),dependencyPackage:JSON.parse(await readFile(path.join(target,'package.json'),'utf8')).dependencies};
await writeFile(path.join(target,'frozen-runtime.json'),JSON.stringify(receipt,null,2)+'\n');
console.log(JSON.stringify(receipt));

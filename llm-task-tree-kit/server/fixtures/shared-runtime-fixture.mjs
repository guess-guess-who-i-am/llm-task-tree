import {mkdir,copyFile,readFile} from 'node:fs/promises';
import path from 'node:path';
export async function installFixtureSupervisor(runtime){
 const source=path.resolve(import.meta.dirname,'../..');
 const files=['scripts/project-service.mjs','server/shared-runtime-service.js'],seen=new Set();
 for(const file of files){
  if(seen.has(file))continue;seen.add(file);
  const content=await readFile(path.join(source,file),'utf8');
  for(const match of content.matchAll(/\b(?:from\s*|import\s*\(\s*|import\s*)(['"])(\.[^'"]+)\1/g)){
   const relative=path.relative(source,path.resolve(source,path.dirname(file),match[2]));
   if(!relative.startsWith('..')&&!path.isAbsolute(relative)&&/\.[cm]?js$/.test(relative)&&!seen.has(relative))files.push(relative);
  }
  await mkdir(path.dirname(path.join(runtime,file)),{recursive:true});
  await copyFile(path.join(source,file),path.join(runtime,file));
 }
}

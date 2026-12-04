import {createHash} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Only byte-identical shipped versions are bound. Custom project hooks,
// global hooks, shell pipelines and unknown scripts retain their own behavior.
// Resolve once at session start, while the project script is still present.
const LEGACY_HASHES={
  'turn-start.mjs':new Set(['2fa90790c30c05a6550cf52e2e8322307e44107dcfddda804c2cc361b10ba023','ead944f0b73bffd259c2d44ffcaa43183c3c5d2f783dd07a61584cefba8e1322','da7d2544fa6a0b1fe4d6429b74afb79b75902310bd9b7f2d8fdd2fcd97c779c9']),
  'stop-postflight.mjs':new Set(['83db6903cfd08bcae0dbba5ec6a0fe49cddafe4a4d1b717e21ab4b4d8b0ea1fe','bbce72be0f795e5eb47b84d8d79616d19049f56253e360967bdc67661ec315b1','83592e5542ff459aa404c440987c55fffdf8eba37605072aab500dff3ee09222','906b48415cb359f5a7cd360914d5f1c8a22afbdfb4db3322d6c68b6f7dfeadf4','699e4101cf934ca6ec74068b57b74ef7c7a99e804c8e46dc45b29df0af5323e2','8e23e8c70f2f2684556650d7034ab34ebf96897691305bc74c3402154c0bbd30',
    // Shipped 2026-10-29 version observed on the resumed extraction project;
    // exact source reconstruction is locked by managed-hook-upgrade.test.js.
    '06138311dab344a0d0e3035b30de40a44471f2b76f860e9787f997eb574c372a'])
};
const runtimeRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export function projectHookForwarder(name){
  if(!Object.hasOwn(LEGACY_HASHES,name))throw new Error('Unknown managed Hook');
  return `// task-tree shared Hook entry; implementation belongs to the configured Kit.\nimport {readFile} from 'node:fs/promises';\nimport path from 'node:path';\nimport {fileURLToPath,pathToFileURL} from 'node:url';\nconst configFile=fileURLToPath(new URL('../../llm-task-tree/task-tree.config.json',import.meta.url));\nconst config=JSON.parse((await readFile(configFile,'utf8')).replace(/^\\uFEFF/,''));\nif(!config.sharedKitDir)throw new Error('Shared IDE runtime is not configured');\nconst kit=path.resolve(path.dirname(configFile),config.sharedKitDir);\nawait import(pathToFileURL(path.join(kit,'templates/codex/hooks',${JSON.stringify(name)})).href);\n`;
}
export async function resolveManagedProjectHook({cwd,sourceFile,command}){
  if(path.resolve(sourceFile)!==path.join(path.resolve(cwd),'.codex/hooks.json'))return command;
  const match=String(command).match(/^(?:node|"[^"]*[\/]node(?:\.exe)?"|[^\s"]*[\/]node(?:\.exe)?)\s+"?\.codex[\/]hooks[\/](turn-start|stop-postflight)\.mjs"?$/);
  if(!match)return command;
  const name=`${match[1]}.mjs`;
  let original;
  try{
    for(const relative of ['.codex','.codex/hooks',`.codex/hooks/${name}`])if((await lstat(path.join(cwd,relative))).isSymbolicLink())return command;
    original=await readFile(path.join(cwd,'.codex/hooks',name));
  }catch(error){
    if(error.code==='ENOENT')throw Object.assign(new Error(`项目 Hook 入口缺失：.codex/hooks/${name}；请从该工作区的真实快照恢复后继续`),{
      code:'HOOK_ENTRY_MISSING',hookSource:sourceFile,workspacePath:cwd,hookPath:path.join(cwd,'.codex/hooks',name)
    });
    throw error;
  }
  const canonical=[path.join(runtimeRoot,'templates/codex/hooks',name),path.join(runtimeRoot,'.codex/hooks',name)].find(existsSync);
  const knownLegacy=LEGACY_HASHES[name].has(createHash('sha256').update(original).digest('hex'));
  if(!canonical){
    if(knownLegacy)throw new Error(`缺少宿主管理 Hook：${name}`);
    return command;
  }
  if(!knownLegacy&&!original.equals(Buffer.from(projectHookForwarder(name)))&&!original.equals(await readFile(canonical)))return command;
  return `"${process.execPath}" "${canonical}"`;
}

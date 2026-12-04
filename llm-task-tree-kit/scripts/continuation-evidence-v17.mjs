import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { treeFixture } from './ide-tree-memory.mjs';
const sha = text => createHash('sha256').update(text).digest('hex');
export const treeEditProtocolPaths = [
  'llm-task-tree/AGENTS.task-tree.md',
  'llm-task-tree/AGENTS.node-writing.md',
  'llm-task-tree/skills/task-tree-grill/SKILL.md',
  'llm-task-tree/skills/task-tree-grill/references/schema-template.md'
];
// Two layouts ship the same protocol: a project carries it under the
// `llm-task-tree/` stub, while the Kit itself keeps those files at its root.
// Resolving only the first form makes every study fail on a path that is
// present, just one level up.
export function resolveProtocolPath(root, file) {
  const nested = path.resolve(root, file);
  if (existsSync(nested)) return nested;
  const flat = path.resolve(root, file.replace(/^llm-task-tree\//, ''));
  return existsSync(flat) ? flat : nested;
}
export async function loadContinuationEvidence({root,cwd,files,protocolPaths=treeEditProtocolPaths}) {
  const paths = [...new Set([...protocolPaths.map(file=>resolveProtocolPath(root,file)),...files.map(file=>path.resolve(cwd,file))])];
  const sources = await Promise.all(paths.map(async file=>({path:file,content:await readFile(file,'utf8')})));
  const entries=sources.map((source,i)=>({...source,contextId:'snapshot-'+i,sha256:sha(source.content)}));
  const seen = new Map(entries.map(e=>[e.path,{contextId:e.contextId,sha256:e.sha256}]));
  const executable=name=>(process.env.PATH||'').split(path.delimiter).map(dir=>path.join(dir,name)).find(existsSync)||null;
  const host={platform:process.platform,nodeExecutable:process.execPath,powershell:executable('powershell'),pwsh:executable('pwsh')};
  return {
    entries,
    message:{role:'system',content:'本轮宿主已按顺序提供适用写树协议与当前产物完整文本；当前文件快照不是测试通过证明。相同哈希的重复读取返回来源收据，变化时返回新全文；无需枚举目录寻找这些已知路径。\n'+JSON.stringify({host,entries})},
    async read(file) {
      file=path.resolve(cwd,file);
      const content=await readFile(file,'utf8'),sha256=sha(content),previous=seen.get(file);
      if(previous?.sha256===sha256)return{path:file,sha256,alreadyInContext:true,contextId:previous.contextId};
      // A new tool result can later be compacted or fail a post-tool hook.
      // Reuse only system snapshots that remain in the supplied context, not
      // an optimistic cache of arbitrary tool results.
      return{path:file,sha256,contextId:'read-'+sha256,content};
    }
  };
}

// Copy *recorded* test artifacts, never invent a test at a prior checkpoint.
export async function captureCompleteSeeds(source,taskIds) {
  const seeds={};
  for(const id of taskIds) {
    // A recorded study carries its own captured seed. The workspace it was
    // captured from is throwaway state and is routinely cleaned up; re-reading
    // a deleted directory would turn a complete record into ENOENT. Reuse the
    // record when the live workspace is gone, and re-capture only when it is
    // still on disk (a live study).
    const recorded=source.seeds?.[id];
    const row=source.rows?.filter(r=>r.taskId===id&&r.method==='full'&&r.status==='completed').sort((a,b)=>b.trial-a.trial)[0];
    if(recorded?.files&&Object.keys(recorded.files).length&&!(row?.workspace&&existsSync(row.workspace))){
      seeds[id]=structuredClone(recorded);
      continue;
    }
    if(!row)throw Error('MISSING_COMPLETED_BASELINE:'+id);
    const f=treeFixture(id),s=f.spec,files={};
    // A NEW current snapshot including actual tests, not a historical checkpoint.
    for(const file of [...new Set([...Object.keys(f.files),s.module,s.config,s.treeFile,s.report,id+'.test.mjs'])])files[file]=await readFile(path.join(row.workspace,file),'utf8');
    const archive=structuredClone(row.archive);
    seeds[id]={sourceVersion:source.version,sourceWorkspace:row.workspace,capturedAt:new Date().toISOString(),files,archive,
      stageStarts:[0,archive.length],treeFile:s.treeFile};
    seeds[id].artifactManifest=Object.fromEntries(Object.entries(seeds[id].files).map(([file,content])=>[file,sha(content)]));
    seeds[id].limitation='New current-state snapshot of completed full baseline copied identically to every arm, including tests. Not the old work-3 checkpoint. Historical pass claims are not proof for changed files/config. No old scores rewritten.';
  }
  return seeds;
}

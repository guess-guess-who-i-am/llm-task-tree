import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runtimeRevision} from '../server/runtime-revision.js';
const expected=await runtimeRevision(process.cwd()),run=promisify(execFile),records=[];
for(const [port,root]of [[5518,process.cwd()],[5505,'/Users/pku1727/Desktop/所接触的人的建模']]){
  const label='local.task-tree.project-'+createHash('sha256').update(root).digest('hex').slice(0,16);
  const info=(await run('launchctl',['print',`gui/${process.getuid()}/${label}`])).stdout;
  const revision=info.match(/TASK_TREE_RUNTIME_REVISION\s*=>\s*([^\s]+)/)?.[1];
  const pid=info.match(/\n\s*pid = (\d+)/)?.[1];
  const project=await(await fetch(`http://127.0.0.1:${port}/api/project`)).json();
  records.push({port,root:project.root,kitDir:project.kitDir,revision,expected,matching:revision===expected,pid});
}
await writeFile('docs/web-search-research/tool-pool-experiment/deployed.json',JSON.stringify({at:new Date().toISOString(),records},null,2)+'\n');
console.log(JSON.stringify(records));process.exitCode=records.every(record=>record.matching)?0:1;

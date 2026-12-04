import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,copyFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {resolveManagedProjectHook} from './managed-project-hooks.js';
test('only exact shipped project hooks are dispatched; customized and global hooks stay unchanged',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'managed-hook-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await mkdir(path.join(cwd,'.codex/hooks'),{recursive:true});
  const command='node .codex/hooks/turn-start.mjs',sourceFile=path.join(cwd,'.codex/hooks.json');
  await copyFile(new URL('./fixtures/legacy-hooks/turn-start.mjs',import.meta.url),path.join(cwd,'.codex/hooks/turn-start.mjs'));
  assert.notEqual(await resolveManagedProjectHook({cwd,sourceFile,command}),command);
  assert.equal(await resolveManagedProjectHook({cwd,sourceFile:'/different/global/hooks.json',command}),command);
  const pipeline=command+' && echo custom';
  assert.equal(await resolveManagedProjectHook({cwd,sourceFile,command:pipeline}),pipeline);
  await writeFile(path.join(cwd,'.codex/hooks/turn-start.mjs'),'// customized hook\n');
  assert.equal(await resolveManagedProjectHook({cwd,sourceFile,command}),command);
});

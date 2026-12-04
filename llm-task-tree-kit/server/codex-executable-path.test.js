import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {codexExecutable} from './global-mcp.js';

test('installed Codex resolves to an executable absolute path when caller PATH is replaced',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'codex-installed-path-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const environment={...process.env,PATH:path.join(root,'only-caller-tools')};
 delete environment.TASK_TREE_CODEX;delete environment.CODEX_CLI_PATH;
 const executable=codexExecutable(environment);
 assert.ok(path.isAbsolute(executable),'resolve the installed CLI before launching with a caller-specific PATH');
 const child=spawnSync(executable,['--version'],{env:{...environment,PATH:[path.dirname(process.execPath),path.dirname(executable),environment.PATH].join(path.delimiter)},encoding:'utf8'});
 assert.equal(child.error,undefined);assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/codex-cli/);
});

test('explicit Codex installation retains priority over automatic discovery',()=>{
 assert.equal(codexExecutable({TASK_TREE_CODEX:process.execPath,PATH:'/missing'}),process.execPath);
 assert.equal(codexExecutable({CODEX_CLI_PATH:process.execPath,PATH:'/missing'}),process.execPath);
});

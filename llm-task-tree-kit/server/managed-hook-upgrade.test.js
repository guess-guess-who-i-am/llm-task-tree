import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {resolveManagedProjectHook} from './managed-project-hooks.js';

test('the observed uncustomized shipped project Hook upgrades to the current host implementation',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'managed-hook-upgrade-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.codex/hooks'),{recursive:true});
 const old=await readFile(new URL('./fixtures/stop-postflight-20261029.mjs',import.meta.url),'utf8');
 assert.equal(createHash('sha256').update(old).digest('hex'),'06138311dab344a0d0e3035b30de40a44471f2b76f860e9787f997eb574c372a');
 const hook=path.join(root,'.codex/hooks/stop-postflight.mjs');await writeFile(hook,old);
 const args={cwd:root,sourceFile:path.join(root,'.codex/hooks.json'),command:'node .codex/hooks/stop-postflight.mjs'};
 assert.notEqual(await resolveManagedProjectHook(args),args.command);
 await writeFile(hook,old+'\n// custom project extension\n');
 assert.equal(await resolveManagedProjectHook(args),args.command,'custom code is never silently replaced');
});

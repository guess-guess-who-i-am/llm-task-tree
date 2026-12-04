import test from 'node:test';
import assert from 'node:assert/strict';
import {gitCommand} from './parallel-worktree.js';

test('Git honors foreground preemption instead of continuing an aborted maintenance command',async()=>{
 const controller=new AbortController();controller.abort();
 await assert.rejects(gitCommand(process.cwd(),['--version'],{signal:controller.signal}),{code:'ABORT_ERR'});
});

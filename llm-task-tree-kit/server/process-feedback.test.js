import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createProcessFeedback} from './process-feedback.js';

test('research feedback never owns completion and disabled guidance sends no model message',async()=>{
 const feedback=createProcessFeedback({guidance:false});
 await feedback.record({name:'apply_patch',args:{patch:'source edit'},result:{ok:true},stateBefore:'old',stateAfter:'new'});
 assert.equal(feedback.completion().allowed,true,'research recognition cannot reject delivery');
 assert.equal(feedback.completion().evidenceComplete,false,'allowing delivery does not invent verification');
 assert.equal(feedback.message(),null);
});

test('actual unittest exit is public command evidence, then expires after a new edit',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'process-unittest-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'tests'));await writeFile(path.join(root,'tests/__init__.py'),'');
 await writeFile(path.join(root,'tests/test_articles.py'),'import unittest\nclass ArticleTest(unittest.TestCase):\n def test_export(self): self.assertEqual(2+2,4)\n');
 const command='python3 -m unittest tests.test_articles -v';
 const {stdout,stderr}=await promisify(execFile)('python3',['-m','unittest','tests.test_articles','-v'],{cwd:root});
 const feedback=createProcessFeedback();
 await feedback.record({name:'apply_patch',result:{ok:true},stateBefore:'old',stateAfter:'new'});
 await feedback.record({name:'exec_command',args:{command},result:{ok:true,exitCode:0,stdout,stderr},stateBefore:'new',stateAfter:'new'});
 assert.deepEqual(feedback.view().verificationState.currentPassedTests,[command]);
 assert.equal(feedback.completion().evidenceComplete,true);
 await feedback.record({name:'apply_patch',result:{ok:true},stateBefore:'new',stateAfter:'newer'});
 assert.deepEqual(feedback.view().verificationState.currentPassedTests,[]);
 assert.equal(feedback.completion().evidenceComplete,false);
 assert.equal(feedback.completion().allowed,true);
});

test('explicit public verification commands are not limited to a test runner name',async()=>{
 const command='./scripts/check-exports --strict';
 const feedback=createProcessFeedback({requiredTests:[command]});
 await feedback.record({name:'exec_command',args:{command},result:{ok:true,exitCode:0},stateBefore:'same',stateAfter:'same'});
 assert.deepEqual(feedback.view().verificationState.currentPassedTests,[command]);
 await feedback.record({name:'exec_command',args:{command},result:{ok:false,exitCode:7},stateBefore:'same',stateAfter:'same'});
 assert.equal(feedback.view().verificationState.tests[0].status,'failed');
 assert.equal(feedback.completion().evidenceComplete,false);
 assert.equal(feedback.completion().allowed,true,'independent delivery checks own final acceptance');
});

test('absolute public commands and incomplete running receipts keep their actual evidence boundary',async()=>{
 const command='/opt/project/check --strict';
 const feedback=createProcessFeedback({requiredTests:[command],guidance:true});
 await feedback.record({name:'exec_command',args:{command},result:{ok:true,running:true,sessionId:'verify-1'},stateBefore:'same',stateAfter:'same'});
 assert.equal(feedback.completion().evidenceComplete,false);
 assert.equal(feedback.view().verificationState.tests[0].status,'unknown');
 await feedback.record({name:'command_session',args:{sessionId:'verify-1'},result:{ok:true,running:false,exitCode:0},stateBefore:'same',stateAfter:'same'});
 assert.equal(feedback.completion().evidenceComplete,true);
 await feedback.record({name:'exec_command',args:{command},result:{ok:true,exitCode:0,truncated:true},stateBefore:'same',stateAfter:'same'});
 assert.equal(feedback.completion().evidenceComplete,false);
 assert.equal(feedback.completion().allowed,true);
});

test('enabled advice projects bounded evidence without copying the task, patch or command output',async()=>{
 const privateBody='UNRELATED_FULL_CONTENT'.repeat(15000);
 const feedback=createProcessFeedback({guidance:true,goal:privateBody});
 await feedback.record({name:'apply_patch',args:{patch:privateBody},result:{ok:true,stdout:privateBody},stateBefore:'old',stateAfter:'new'});
 await feedback.record({name:'exec_command',args:{command:'python3 -m unittest discover -v'},result:{ok:true,exitCode:0,stdout:privateBody},stateBefore:'new',stateAfter:'new'});
 const first=feedback.message();
 assert.ok(Buffer.byteLength(first.content)<8000);
 assert.doesNotMatch(first.content,/UNRELATED_FULL_CONTENT|originalAction|observations/);
 assert.match(first.content,/unittest/);
 for(let i=0;i<25;i++)assert.equal(feedback.message().content,first.content,'reading advice cannot grow history or state');
 assert.equal(feedback.view().observations.length,2,'full observed records remain available to the research consumer');
});

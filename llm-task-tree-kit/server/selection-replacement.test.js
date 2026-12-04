import test from 'node:test';
import assert from 'node:assert/strict';
import {replaceNodeSelection,selectionFieldValue} from './selection-replacement.js';
import '../public/selection-discussion.js';
const {displayRange,promptFor}=globalThis.TaskTreeSelection;
const markdown='# LLM Task Graph\n\n## ROOT - 示例\n- Problem: 重复文字，重复文字。\n- Approach:\n  - 先调查\n  - 再验证\n- Notes: 保留其它字段\n\n# GraphState\n- Current: ROOT\n# Edges\n';
const body={nodeId:'ROOT',field:'Problem',baseline:'重复文字，重复文字。',start:5,end:9,replacement:'准确表述'};
test('replaces exact second occurrence and retains other fields and graph state',()=>{
 const result=replaceNodeSelection(markdown,body);
 assert.equal(selectionFieldValue(result.markdown,'ROOT','Problem'),'重复文字，准确表述。');
 assert.ok(result.markdown.includes('- Notes: 保留其它字段'));assert.ok(result.markdown.includes('- Current: ROOT'));
});
test('stale baseline conflicts, invalid ranges and protected fields are rejected',()=>{
 assert.throws(()=>replaceNodeSelection(markdown,{...body,baseline:'重复文字，修改文字。'}),e=>e.status===409);
 for(const change of [{field:'Next'},{start:-1},{end:100},{end:5},{replacement:null}])assert.throws(()=>replaceNodeSelection(markdown,{...body,...change}));
});
test('multiline field matches editor and preserves the rest of the field',()=>{
 const b={...body,field:'Approach',baseline:'先调查\n再验证',start:4,end:7,replacement:'再实验'};
 assert.equal(selectionFieldValue(replaceNodeSelection(markdown,b).markdown,'ROOT','Approach'),'先调查\n再实验');
});
test('display mapping preserves repeated occurrence, whitespace and rejects ellipsis',()=>{
 assert.deepEqual(displayRange('重复  文字，重复文字。','重复 文字，重复文字。',6,10),{start:7,end:11});
 assert.deepEqual(displayRange('先调查\n再验证','先调查 再验证',4,7),{start:4,end:7});
 assert.equal(displayRange('很长很长的原文','很长…',0,3),null);
 assert.equal(displayRange('abc','另一个字段',0,2),null);
});
test('rewrite contract only asks to replace selection; discussion does not claim writes',()=>{
 assert.match(promptFor(body,'精炼',true),/只输出可直接替换/);
 assert.match(promptFor(body,'解释',false),/不要声称已修改/);
});

test('visible title replacement updates the heading rather than creating a semantic field',()=>{
 const result=replaceNodeSelection(markdown,{nodeId:'ROOT',field:'Title',baseline:'示例',start:0,end:2,replacement:'明确主题'});
 assert.match(result.markdown,/## ROOT - 明确主题/);
 assert.equal(selectionFieldValue(replaceNodeSelection(markdown,{nodeId:'ROOT',field:'Title',baseline:'示例',start:0,end:2,replacement:'符号 $& 保留'}).markdown,'ROOT','Title'),'符号 $& 保留');assert.equal(result.markdown.includes('- Title:'),false);
 assert.throws(()=>replaceNodeSelection(markdown,{nodeId:'ROOT',field:'Title',baseline:'示例',start:0,end:2,replacement:'标题\n污染'}));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {COMPLETION_REVIEW_TOOL,parseCompletionReview} from './node-completion-review.js';
import {validateToolArguments} from './tool-arguments.js';
import {createReviewResultRecovery} from './review-result-recovery.js';

const verdict={verdict:'failed',goalSatisfied:false,reason:'入口缺失',evidence:['目录没有入口'],issues:[{id:'entry',problem:'入口缺失'}]};
function invalid(draft){try{validateToolArguments(COMPLETION_REVIEW_TOOL.function.parameters,draft);parseCompletionReview(JSON.stringify(draft));}catch(error){return error;}assert.fail('expected invalid');}
function start(draft){const state=createReviewResultRecovery(COMPLETION_REVIEW_TOOL),error=invalid(draft);
  state.reject(draft,error,{coreValid:true});state.reject(draft,error,{coreValid:true});return state;}

test('a typed field replacement cannot change an accepted failed verdict or delete its evidence',()=>{
 const draft={...verdict,sources:[{url:'https://example.org'}]},state=start(draft);
 assert.throws(()=>state.decode({replacement:'说明',verdict:'pass'}),/不支持字段/);
 const fixed=state.decode({replacement:'说明'});
 assert.deepEqual(fixed,{...draft,sources:[{url:'https://example.org',finding:'说明'}]});
 assert.deepEqual(draft.sources,[{url:'https://example.org'}],'原始回执不变');
});

test('successive attachment defects advance to the next typed field without losing the first fix',()=>{
 const draft={...verdict,sources:[{url:'https://example.org'}],treeState:{status:'consistent'}},state=start(draft);
 const first=state.decode({replacement:'说明'});
 assert.equal(state.reject(first,invalid(first),{coreValid:true}),true);
 assert.match(state.instruction,/treeState.reason/);
 const final=state.decode({replacement:'树与入口缺失结论一致'});
 validateToolArguments(COMPLETION_REVIEW_TOOL.function.parameters,final);
 assert.equal(parseCompletionReview(JSON.stringify(final)).verdict,'failed');
 assert.equal(final.sources[0].finding,'说明');
});

test('malformed replacement attempts keep the locked original draft',()=>{
 const draft={...verdict,sources:[{url:'https://example.org'}]},state=start(draft);
 let error;try{state.decode({replacement:17});}catch(e){error=e;}
 state.reject({replacement:17},error,{coreValid:false});
 assert.equal(state.mode,'field');assert.equal(state.decode({replacement:'说明'}).verdict,'failed');
});

test('reset after new user input removes frozen drafts and forced recovery',()=>{
 const state=start({...verdict,sources:[{url:'https://example.org'}]});state.clear();
 assert.equal(state.mode,undefined);assert.equal(state.tool(),COMPLETION_REVIEW_TOOL);assert.equal(state.actionRequired,false);
});

test('missing nested fields have machine-readable paths without changing readable errors',()=>{
 const error=invalid({...verdict,sources:[{url:'https://example.org'}]});
 assert.equal(error.argumentPath,'arguments.sources[0].finding');assert.match(error.message,/arguments.sources\[0\].*缺少 finding/);
});


test('dependency-scope semantic rejection stays a typed attachment repair with its claim preserved',()=>{
 const draft={...verdict,dependencyScope:{complete:true,files:[]}},state=start(draft);
 assert.equal(state.mode,'field');assert.match(state.instruction,/dependencyScope/);
 const fixed=state.decode({replacement:{complete:false,files:[]}});
 assert.equal(parseCompletionReview(JSON.stringify(fixed)).verdict,'failed');
 assert.deepEqual(fixed.issues,verdict.issues);assert.equal(fixed.dependencyScope.complete,false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {terms,bm25Scores,rankMethods,candidateId,measures,METHOD_NAMES} from './web-ranking-experiment-methods.mjs';
const row=(url,title,query,rank)=>({url,title,rankScore:1/(60+rank),matches:[{query,direction:query,rank,content:title}]});
test('rankings retain every unique candidate including lexical nonmatches',()=>{
 const rows=[row('https://x/a','Node connection pool','network',1),row('https://x/b','如何保存任务树记忆','memory',2),row('https://x/c','Unrelated soccer','network',3)];
 for(const name of METHOD_NAMES)assert.deepEqual([...rankMethods(rows,'task tree memory')[name]].sort(),[0,1,2]);
 assert.ok(terms('任务树记忆').includes('记忆'));
});
test('BM25 promotes query evidence, handles empty input and is not a relevance verdict',()=>{
 const rows=[row('https://x/a','Soccer','q',1),row('https://x/b','git worktree isolated branch merge','q',2)];
 assert.ok(bm25Scores(rows,'git worktree merge')[1]>bm25Scores(rows,'git worktree merge')[0]);
 assert.deepEqual(bm25Scores([],'test'),[]);
});
test('duplicate titles can be spread without losing the tail',()=>{
 const rows=[row('https://x/a','git worktree branch','isolation',1),row('https://x/b','git worktree branch','isolation',2),row('https://x/c','merge conflict resolution','merge',3)];
 const output=rankMethods(rows,'git worktree merge conflict');
 assert.equal(output['coverage-mmr'].length,3);
 assert.notEqual(output['mmr-0.5'][0],output['mmr-0.5'][1]);
 assert.deepEqual(output,rankMethods(rows,'git worktree merge conflict'));
});
test('metrics expose unlabeled entries, correct graded gains and supported coverage',()=>{
 const rows=[row('https://x/a','A','q',1),row('https://x/b','B','q',2),row('https://x/c','C','q',3)];
 const labels=new Map([[candidateId(rows[0]),{score:3,supports:['a']}],[candidateId(rows[1]),{score:0,supports:[]}]]);
 const m=measures([0,1,2],rows,labels,['a','b'],3);
 assert.equal(m.judged,2);assert.equal(m.precision,1/3);assert.equal(m.coverage,0.5);assert.equal(m.ndcg,1);
});

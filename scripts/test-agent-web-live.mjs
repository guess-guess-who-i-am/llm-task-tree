import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';

const project = path.resolve(process.argv[2] || process.cwd());
const artifacts = await mkdtemp(path.join(os.tmpdir(),'ide-web-live-'));
const runtime = await createSharedAgentRuntime({cwd:project,environment:{TASK_TREE_PROJECT_ROOT:project}});
const report={project,artifacts,tools:runtime.tools.map(t=>t.function.name).filter(name=>['web_search','fetch_url','download_file','read_document'].includes(name)),timings:{}};
async function timed(name,fn){const start=performance.now();try{return await fn();}finally{report.timings[name]=Math.round(performance.now()-start);}}
try {
  assert.equal(report.tools.length,4);
  const [search,page]=await Promise.all([
    timed('webSearchMs',()=>runtime.call('web_search',{query:'Attention Is All You Need arxiv 1706.03762',topK:3})),
    timed('fetchPageMs',()=>runtime.call('fetch_url',{url:'https://arxiv.org/abs/1706.03762'}))
  ]);
  assert.ok(search.results.some(r=>r.url.includes('1706.03762')),'search did not find actual target paper');
  assert.ok(page.content.includes('Attention Is All You Need'));
  const pdfLink=page.links.find(link=>link.url.includes('/pdf/1706.03762'));
  assert.ok(pdfLink,'page did not expose original PDF link');
  const download=await timed('downloadMs',()=>runtime.call('download_file',{url:pdfLink.url,path:path.join(artifacts,'knowledge/attention.pdf')}));
  assert.equal(download.verifiedType,'pdf');
  assert.ok((await readFile(download.path)).subarray(0,1024).includes(Buffer.from('%PDF-')));
  const document=await timed('readDocumentMs',()=>runtime.call('read_document',{path:download.path}));
  assert.ok(document.content.includes('Transformer'));
  assert.ok(document.content.includes('References'));
  report.searchResults=search.results.map(r=>({title:r.title,url:r.url}));
  report.searchFailures=search.failures;
  report.page={title:page.title,characters:page.content.length,truncated:page.truncated};
  report.download=download;
  report.document={characters:document.content.length,pages:(document.content.match(/【第 \d+ 页】/g)||[]).length,truncated:document.truncated};
  report.ok=true;
} catch(error) {report.ok=false;report.error=error.message;process.exitCode=1;}
finally {await runtime.close();console.log(JSON.stringify(report,null,2));}

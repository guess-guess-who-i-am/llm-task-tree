import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import {requirementsSources,prepareRequirements,buildRequirementsDocx,validateRequirementsMarkdown,requirementsFilename,REQUIREMENTS_PROMPT} from './requirements-export.js';

test('requirements gather linked descendants, deduplicate folded roots, scope subtrees and keep an unsaved view',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'requirements-sources-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'subtrees'));
  const main='# LLM Task Graph\n## ROOT - 项目\n- Problem: 业务目标\n## A - 模块索引\n- SubtreeFile: subtrees/A.md\n- Problem: 重复索引\n# Edges\n';
  const child='# LLM Task Graph\n## A - 模块\n- SubtreeFile: subtrees/A.md\n- Problem: 实际规则\n## B - 子功能\n- Metrics: 可观察的验收条件\n# Edges\n';
  await writeFile(path.join(root,'task-tree.md'),main);await writeFile(path.join(root,'subtrees/A.md'),child);
  await writeFile(path.join(root,'other.md'),'## ROOT - 其它树\n- Problem: 不得泄漏\n');
  const tree={id:'method',title:'项目',path:'task-tree.md'};
  const all=await requirementsSources(root,tree,{markdown:main.replace('业务目标','未保存目标')});
  assert.equal(all.sources.length,3);assert.equal(all.sources[0].fields.Problem,'未保存目标');
  assert.equal(all.sources.filter(s=>s.key.endsWith('#A')).length,1);assert.equal(all.sources[1].fields.Problem,'实际规则');
  assert.doesNotMatch(JSON.stringify(all),/不得泄漏|重复索引/);
  assert.equal((await requirementsSources(root,tree,{path:'subtrees/A.md'})).sources.length,2);
  await assert.rejects(requirementsSources(root,tree,{path:'other.md'}),/不属于/);
  await symlink(path.join(root,'other.md'),path.join(root,'subtrees/link.md'));
  await assert.rejects(requirementsSources(root,tree,{markdown:main.replace('subtrees/A.md','subtrees/link.md')}),/符号链接/);
});

test('generation uses one explicit text call and the selected tree, preserving missing information and reporting missing children',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'requirements-model-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'## ROOT - 图书借阅\n- Problem: 管理图书借阅\n## A - 未就绪\n- SubtreeFile: subtrees/missing.md\n');
  let count=0;const tree={id:'books',title:'图书借阅',path:'task-tree.md'};
  const result=await prepareRequirements({projectRoot:root,tree,input:{},complete:async(messages,target)=>{
    count++;assert.equal(target,tree);assert.equal(messages[0].content,REQUIREMENTS_PROMPT);assert.match(messages[1].content,/管理图书借阅/);
    return {text:'# 图书借阅 需求填写文档\n\n确认人【待填写】。'};
  }});
  assert.equal(count,1);assert.match(result.markdown,/【待填写】/);assert.equal(result.warnings.length,1);
  const controller=new AbortController();controller.abort();
  await assert.rejects(prepareRequirements({projectRoot:root,tree,input:{},signal:controller.signal,complete:()=>{count++;}}));assert.equal(count,1);
});

test('Word is a real editable OOXML document with headings, repeated table headers, A4 geometry and all long text',async()=>{
  const markdown='# 中文需求文档\n\n目标 **加粗要求** 和 &amp; 字符。\n\n## 项目基本信息\n\n| 字段 | 内容 |\n| --- | --- |\n| 确认人 | 【待填写】 |\n| 长内容 | '+('业务规则全文保留。'.repeat(600))+'终点标记 |\n\n### 验收场景\n\n1. 准备资料\n2. 核对结果\n';
  const zip=await JSZip.loadAsync(await buildRequirementsDocx(markdown));const xml=await zip.file('word/document.xml').async('string');
  assert.match(xml,/中文需求文档/);assert.match(xml,/终点标记/);assert.match(xml,/【待填写】/);assert.match(xml,/w:tblHeader/);
  assert.match(xml,/w:pStyle w:val="Title"/);assert.match(xml,/w:pgSz w:w="11906" w:h="16838"/);assert.match(xml,/w:b\//);assert.match(xml,/1\. /);assert.match(xml,/2\. /);
  assert.equal((xml.match(/业务规则全文保留/g)||[]).length,600);
  assert.match(await zip.file('word/styles.xml').async('string'),/w:eastAsia="宋体"/);
});

test('invalid and unsupported inputs never produce disguised Word files',async()=>{
  for(const value of ['',null,{},'x'.repeat(200001),'<script>alert(1)</script>','![image](https://invalid.test/a.png)','```js\nx()\n```'])assert.throws(()=>validateRequirementsMarkdown(value));
  await assert.rejects(buildRequirementsDocx(''),/正文/);
  assert.doesNotMatch(requirementsFilename('x/../a\n:*?"<>|'),/[\\/:*?"<>|\n]/);
});

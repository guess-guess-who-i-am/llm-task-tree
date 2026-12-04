import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const graph='# LLM Task Graph\n## ROOT - 完整交付\n- Problem: 交付运行模块及其公共接口\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';

for(const prefix of ['./','../llm-task-tree-kit/server/','../marketplace/plugins/task-tree/runtime/server/']){
  test(`${prefix} actual scheduler hands global and mapped criteria to execution and preserves business evidence for review`,async t=>{
    const {createParallelCodexCoordinator}=await import(new URL(`${prefix}codex-coordinator.js`,import.meta.url));
    const root=await mkdtemp(path.join(os.tmpdir(),'final-repair-handoff-'));
    t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50}));
    await writeFile(path.join(root,'task-tree.md'),graph);
    let calls=0,checks=0;
    const reports=[{text:'业务成果 result.txt 内容为42；统一验证见 result.txt',round:1}];
    const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
      calls++;
      assert.match(options.prompt,/公共调用实际返回数值42/);
      assert.match(options.prompt,/必须以真实运行结果说明终态/);
      assert.doesNotMatch(options.prompt,/无关药房目标/);
      await writeFile(path.join(options.cwd,'result.txt'),'42');
      return {status:'completed',threadId:'worker',output:'维护完成',messages:[{role:'assistant',content:'维护完成'}],
        presentation:{process:reports[0].text,answer:'维护完成',preMaintenanceReports:reports}};
    },reviewTurn:async options=>{
      checks++;
      const manifest=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/coordination-evidence.json'),'utf8'));
      assert.deepEqual(manifest.jobs[0].preMaintenanceReports,reports);
      assert.equal(manifest.jobs[0].output,'维护完成');
      assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'42');
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际结果为42',evidence:['result.txt 内容42']})};
    }});
    const started=await coordinator.start([{taskId:'runtime',nodeId:'ROOT',instruction:'写入 result.txt',deliverables:[{path:'result.txt',mode:'update'}]}],
      {incremental:true,finalReviewOnly:true,acceptanceCriteria:['公共调用实际返回数值42'],
        coverage:[{goal:'必须以真实运行结果说明终态',taskIds:['runtime']},{goal:'无关药房目标',taskIds:['other']}]});
    const finished=await coordinator.wait(started.id);await coordinator.drain();
    assert.equal(finished.status,'accepted',finished.error);
    assert.equal(calls,1);assert.equal(checks,1);
    assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'42');
  });

  test(`${prefix} direct-node checker receives pre-maintenance claims through candidate evidence without granting them truth`,async t=>{
    const {createDirectNodeWorkspace}=await import(new URL(`${prefix}direct-node-workspace.js`,import.meta.url));
    const root=await mkdtemp(path.join(os.tmpdir(),'direct-maintenance-handoff-'));
    t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50}));
    await writeFile(path.join(root,'task-tree.md'),graph);
    const reports=[{text:'旧声明说值为41，最终以实际文件为准',round:1}];
    let reviews=0;
    const executor=createDirectNodeWorkspace({projectRoot:root,repairTurn:null,reviewTurn:async options=>{
      reviews++;
      const evidence=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
      assert.deepEqual(evidence.preMaintenanceReports,reports);
      assert.match(options.prompt,/须核对当前产物/);
      assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'42');
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'当前产物确认为42，旧声明不成立',evidence:['实际文件42']})};
    }});
    const state=await executor.prepare('direct-receipt');
    await writeFile(path.join(state.workerPath,'result.txt'),'42');
    const receipt=await executor.finish(state,{status:'completed',nodeId:'ROOT',objective:'交付42',output:'维护完成',
      presentation:{process:'已修正为42',answer:'维护完成',preMaintenanceReports:reports}});
    assert.equal(receipt.review.verdict,'pass');assert.equal(reviews,1);
    assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'42');
  });
}


test('every shipped runtime contains the modules referenced by its installed Hook entry points',async()=>{
  for(const prefix of ['../','../llm-task-tree-kit/','../marketplace/plugins/task-tree/runtime/']){
    const base=new URL(prefix,import.meta.url);
    const hooks=new URL(prefix==='../'?'.codex/hooks/':'templates/codex/hooks/',base);
    for(const name of ['turn-start.mjs','stop-postflight.mjs']){
      const script=await readFile(new URL(name,hooks),'utf8');
      for(const match of script.matchAll(/loadRuntimeModule\(root,\s*['"]([^'"]+)['"]\)/g)){
        const module=await import(new URL('server/'+match[1],base));
        assert.ok(module,`${prefix}${match[1]}`);
      }
    }
  }
});


test('repair handback replaces obsolete business claims before the fresh final review',async t=>{
  const {createParallelCodexCoordinator}=await import('./codex-coordinator.js');
  const root=await mkdtemp(path.join(os.tmpdir(),'repair-receipt-refresh-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50}));
  await writeFile(path.join(root,'task-tree.md'),graph);
  let checks=0;
  const old=[{text:'旧实现返回0',round:1}],fixed=[{text:'已修正返回42并验证 tests/result',round:2}];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    startTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'0');return {status:'completed',output:'维护完成',presentation:{answer:'维护完成',process:'初次业务证据',preMaintenanceReports:old}};},
    repairTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'42');return {status:'completed',output:'维护已补齐',presentation:{answer:'维护已补齐',process:'已修正业务证据',preMaintenanceReports:fixed}};},
    reviewTurn:async options=>{
      checks++;
      if(checks===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'实际值为0',issues:[{id:'value',problem:'result.txt 应为42',files:['result.txt']}],evidence:['读取结果为0']})};
      const manifest=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/coordination-evidence.json'),'utf8'));
      assert.deepEqual(manifest.jobs[0].preMaintenanceReports,fixed);
      assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'42');
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'已验证42',evidence:['实际读取42']})};
    }});
  const started=await coordinator.start([{taskId:'runtime',nodeId:'ROOT',instruction:'写入result.txt返回42',deliverables:[{path:'result.txt',mode:'update'}]}],{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(checks,2);
});

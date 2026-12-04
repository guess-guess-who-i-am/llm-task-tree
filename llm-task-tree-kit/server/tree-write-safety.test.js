import test from 'node:test';
import assert from 'node:assert/strict';
import {assertRenderableTree,assertMainTreeWrite} from './tree-write-safety.js';
import {createHash} from 'node:crypto';

const current='# LLM Task Graph\n## ROOT - 根目标\n## OLD - 过时节点\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n## E1 - 旧关系\n- Endpoints: ROOT, OLD\n';
const replacement='# LLM Task Graph\n## ROOT - 根目标\n## NEW - 新节点\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n## E2 - 新关系\n- Endpoints: ROOT, NEW\n';
const deletion={deleteNodeIds:['OLD'],expectedSha256:createHash('sha256').update(current).digest('hex')};

test('explicit restructuring accepts exact removed IDs on the latest snapshot',()=>{
  assert.doesNotThrow(()=>assertMainTreeWrite(current,replacement,deletion));
  assert.throws(()=>assertMainTreeWrite(current,replacement),/丢失|删除/);
});

test('restructuring cannot overwrite a newer snapshot, conceal a deletion or leave stale links',()=>{
  assert.throws(()=>assertMainTreeWrite(current+'\n',replacement,deletion),/版本|更新|重新读取/);
  assert.throws(()=>assertMainTreeWrite(current,replacement,{...deletion,deleteNodeIds:['ROOT']}),/删除|不匹配/);
  assert.throws(()=>assertMainTreeWrite(current,replacement+'\n## E3 - 失效边\n- Endpoints: ROOT, OLD\n',deletion),/OLD|引用/);
  assert.throws(()=>assertMainTreeWrite(current,replacement.replace('## ROOT - 根目标\n',''),{...deletion,deleteNodeIds:['ROOT','OLD']}),/焦点|ROOT/);
});

test('every node heading is validated before the node parser can ignore it',()=>{
  for(const newline of ['\n','\r\n']) {
    for(const heading of ['## DOC_S13_药品业务入口','## N1','## N1 -','## N1 -   ','##']) {
      assert.throws(()=>assertRenderableTree(['# LLM Task Graph','## ROOT - 根节点',heading,'# GraphState','# Edges'].join(newline)),/节点标题/);
    }
  }
});

test('valid ASCII IDs support Chinese titles without adding section requirements',()=>{
  assert.doesNotThrow(()=>assertRenderableTree('## N1 - 中文标题\n- Notes: 中文正文\n'));
  assert.doesNotThrow(()=>assertRenderableTree('## N1 - 中文标题\r\n# Edges\r\n## E1 - 中文边标题\r\n'));
  assert.throws(()=>assertRenderableTree('## N1_中文 - 合法标题\n'),/节点 ID/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';

test('invalid small-experiment selections stop before environment or API calls',()=>{
  for(const args of [['--families','unknown'],['--families','small,small'],['--workers','0'],['--workers','1,1'],['--workers','9']]){
    const result=spawnSync(process.execPath,[path.join(import.meta.dirname,'benchmark-tree-history-parallel.mjs'),...args],{encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/families须|workers须/);
  }
});

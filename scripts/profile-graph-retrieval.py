"""Read-only function profile of the exact installed GraphToolCall implementation.

Separate in-memory instance: never interrupts or replaces the shared graph worker.
Output goes to stdout; the caller captures it as a diagnostic artifact.
"""
import cProfile
import functools
import importlib.util
import json
import os
import pstats
import sys
import time
from pathlib import Path

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
root = Path('/Users/pku1727/.codex')
spec = importlib.util.spec_from_file_location('installed_graph_index', root / 'hooks/graph_skill_index.py')
index = importlib.util.module_from_spec(spec)
spec.loader.exec_module(index)
registry = json.loads((root / 'skill-registry/skills-index.json').read_text())
worker = index._GraphWorker(Path(registry['externalGraphPath']))
report = {'schema': 'graph-function-profile/v1', 'runs': []}
queries = [
    '请实际完善 N9 身体底盘：将已有 N9_1 睡眠习惯和 N9_2 时间安排写成可立即行动的子节点，沿用这两个 ID，按需加一个身体活动子节点。调用 task_tree_subtree(action="write",path="subtrees/N9-subtree.md",foldRoot="N9",markdown,reason) 保存独立子树，保留 ROOT、收入分支全部事实和 GraphState。先 focus 和 read，只有必要时才读协议；不要查 IDE 工程实现。主树超过12KiB不是阻塞，不要整理或折叠其它分支。中间进度用简短中文，成功后明确写“本轮已完成”并说明实际改动；失败就明确写未完成与原因。不要编造个人身体情况，提供普通作息与时间安排，不做医学诊断。',
    '定位并行 IDE 的执行延迟，按函数计时，不修改业务树。'
]

for run, query in enumerate([queries[0], queries[0], queries[1]]):
    profiler = cProfile.Profile()
    started = time.perf_counter()
    profiler.enable()
    results = worker.query({'query': query, 'top_k': 8})
    profiler.disable()
    stats = pstats.Stats(profiler)
    functions = []
    for (file, line, function), (primitive, calls, self_time, cumulative, callers) in stats.stats.items():
        functions.append({'file': file, 'line': line, 'function': function, 'calls': calls,
                          'selfMs': self_time * 1000, 'cumulativeMs': cumulative * 1000})
    functions.sort(key=lambda row: row['cumulativeMs'], reverse=True)
    report['runs'].append({'run': run + 1, 'cold': run == 0,
                           'totalMs': (time.perf_counter() - started) * 1000,
                           'loads': worker.loads, 'resultCount': len(results),
                           'functions': functions})

# Falsifiable local experiment: memoize only pure query interpretation, not
# candidate metadata or results. Use the same warmed graph and compare full
# result records including order/scores/evidence, not just result count.
from graph_tool_call.retrieval import semantic_scorer
def wall_query(query):
    start = time.perf_counter()
    value = worker.query({'query': query, 'top_k': 8})
    return value, (time.perf_counter() - start) * 1000

baseline, baseline_ms = wall_query(queries[0])
originals = {}
for name in ('infer_query_result_shape', 'infer_query_action'):
    original = getattr(semantic_scorer, name)
    originals[name] = original
    setattr(semantic_scorer, name, functools.lru_cache(maxsize=256)(original))
cached, cached_ms = wall_query(queries[0])
alternate_cached, alternate_cached_ms = wall_query(queries[1])
cache_info = {name: getattr(semantic_scorer, name).cache_info()._asdict() for name in originals}
for name, fn in originals.items():
    setattr(semantic_scorer, name, fn)
restored, restored_ms = wall_query(queries[0])
alternate, alternate_ms = wall_query(queries[1])
assert baseline == cached == restored, 'Caching changed full-query retrieval results'
assert alternate == alternate_cached, 'Caching changed alternate-query results'
report['memoizationExperiment'] = {
    'scope': 'Independent diagnostic process only; no installed library edits',
    'baselineMs': baseline_ms, 'cachedMs': cached_ms, 'restoredMs': restored_ms,
    'alternateCachedMs': alternate_cached_ms, 'alternateBaselineMs': alternate_ms,
    'fullResultsExactlyEqual': True, 'cacheInfo': cache_info
}
print(json.dumps(report, ensure_ascii=False))

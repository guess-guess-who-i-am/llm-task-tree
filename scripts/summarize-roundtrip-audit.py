"""Render the frozen structural audit; never call models or re-read user data."""
import collections, csv, gzip, html, importlib.util, json, pathlib

base=pathlib.Path(__file__).resolve().parents[1]
out=base/'docs/roundtrip-audit-20261123'
spec=importlib.util.spec_from_file_location('audit',base/'scripts/audit-roundtrip-history.py')
audit=importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)
projects=[]
for host in ['local','hyf','fqd']:
    plain=out/(host+'.json')
    compressed=out/(host+'.json.gz')
    data=json.loads(plain.read_text() if plain.exists() else gzip.decompress(compressed.read_bytes()))
    projects += [p|{'host':host} for p in data['projects']]
rounds=[r|{'host':p['host'],'root':p['root']} for p in projects for r in p['rounds']]
coverage=sum((collections.Counter(p['coverage']) for p in projects),collections.Counter())
periods={}
for name,since in [('all',''),('since_2026_11_21_UTC','2026-11-21'),('recent_since_2026_11_22_20_CST','2026-11-22T12'),('since_2026_11_23_08_CST','2026-11-23')]:
    rows=[r for r in rounds if r['startedAt']>=since]
    periods[name]={'rounds':len(rows),'totalMs':audit.distribution([r['totalMs'] for r in rows]),'firstDeltaMs':audit.distribution([r.get('firstDeltaMs') for r in rows]),'requestBytes':audit.distribution([r.get('requestBytes') for r in rows]),'singleToolRounds':sum(r.get('toolCalls')==1 for r in rows),'zeroToolRounds':sum(r.get('toolCalls')==0 for r in rows),'components':{k:audit.distribution([r.get('components',{}).get(k) for r in rows]) for k in ['toolSchemaBytes','systemMessageBytes','userMessageBytes','toolReceiptBytes']}}
roles={role:{'rounds':len(rows),'aggregateModelMs':sum(r['totalMs'] for r in rows)} for role in sorted(set(r['role'] for r in rounds)) for rows in [[r for r in rounds if r['role']==role]]}
summary={'candidateRoots':len(projects),'rootsWithModelTiming':sum(bool(p['rounds']) for p in projects),'runs':sum(len(p['runs']) for p in projects),'coverage':dict(coverage),'periods':periods,'roles':roles,'diagnosticEvents':sum(p['coverage'].get('diagnosticEvents',0) for p in projects),'readFailures':[e|{'root':p['root'],'host':p['host']} for p in projects for e in p['failures']]}
(out/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2))
with (out/'projects.csv').open('w',newline='',encoding='utf-8-sig') as stream:
    writer=csv.writer(stream)
    writer.writerow(['host','root','exists','runs','modelRounds','roundP50Ms','roundP90Ms','diagnosticFiles','readFailures','firstRound','lastRound'])
    for p in projects:writer.writerow([p['host'],p['root'],p['exists'],len(p['runs']),len(p['rounds']),p['metrics']['modelMs']['p50'],p['metrics']['modelMs']['p90'],p['coverage'].get('diagnosticFilesRead',0),len(p['failures']),p['range']['firstRound'],p['range']['lastRound']])
findings=json.loads((out/'findings.json').read_text())
recent=periods['recent_since_2026_11_22_20_CST']
headline=f"已扫描32个候选目录中的全部可读运行文件与结构日志，包含528次运行、87,554个去重后有完整计时的模型轮次、227,132条结构事件，读取约1.49GB原记录。18个目录有模型计时；其余目录没有对应保留记录。此次扫描未出现读取错误。"
intro='慢主要由串行关键路径、每轮固定请求成本和宿主重复续跑叠加。确有一小时级空转，不能全部解释为任务复杂；也没有证据说取消验收或单纯加人数就能解决。'
measurement=f"全部样本模型轮次中位14.36秒、P90为37.73秒；北京时间11月22日20:00之后2,458轮中位14.65秒、P90为30.07秒，均为gpt-6.1-sol/high。同期首个有效增量中位11.38秒；它可能是推理或工具参数，不等于首个可见文字。"
limits='这不是从安装至今未删减的全部历史：诊断日志按约8MiB保留策略回收，旧记录可能已经不存在。读取的是每个候选根目录当前保留的记录，不遍历备份工作区或读取无关私有会话。部分计时条目未完成；计时缺失不补零。模型区间包括重试，累计工作量不能当用户墙时；工具、Hook与摘要可能嵌套，不能直接相加。字节不等于token；含缓存的累计inputTokens不能当净费用。所有分位数是观察结果，不是超时门槛。'
methods=[
('规划与分工','判断已知独立成果是否尽早启动、真实依赖是否过粗、最长分支剩余工作是否可拆；有真实重叠才记并行。','不按人数打分，不按文件数平分，不强迫先完整规划再派发。'),
('查证与诊断','新证据能否排除假说、澄清输入或定位首次偏离；合理探索是中性，前提不足是未知。','不以有没有改文件或查询是否命中评判有效性。'),
('工具与实现','按当时公开契约核对参数；同状态相同失败重放才有可证负例；真实修改须由适用检查消费。','参数错误与外部故障分开，不把测试发现错误判成测试动作错误。'),
('整合与交付','下游确实使用了当前产物版本、冲突在Git索引清零、成功分支成果被保留且可消费。','queued、报告存在或文件变化均不是消费成功。'),
('验收与结束','仅检查影响用户目标的未决项；旧正确回执在对应输入未变时复用；缺项必须触发实际动作。','不为形式一致性买重复汇报，不以过程评分替代真实验收。'),
('总体净收益','同输入、同gpt-6.1-sol配置和质量要求，比较完整交付时间、累计token、返工、失败和真实并行。','步骤分数不是任务成功概率。没有有效对照时不宣称提速20%或任何百分比。')]
strategy='参考文件夹暂按桌面ide/过程奖励中已找到的方法处理；用户尚未补充其所指文件夹的确切位置。它已有小样本局部标签准确率8/12→10/12，但评分token和耗时增加；旧验证链同结果多2,397token、30.719秒。因此采用正/中/负/未知四类及可核对证据，不默认给每轮增加模型裁判，不把未校准的小数当成功率。'
proof='本轮确定修复回答方式澄清后的纯文字空转入口。先在旧代码上得到auto≠required的失败，再修改请求工具选择；17项相关模型循环回放和5项过程评分回归通过，均为本地HTTP/工具夹具，不是新付费模型实验。规范Kit与根运行时、插件发行副本已同步该修改；尚未重启全部运行服务，当前在途任务不会被热替换。'
sources=[
('完整扫描与去重模型轮次','local.json.gz、hyf.json.gz、fqd.json.gz；每轮带源文件和事件索引或行号'),
('所有当前终态错误','local-job-errors.json、hyf-job-errors.json、fqd-job-errors.json；已恢复且被覆盖的旧终态不能从此表重建'),
('近期分工与20轮评分误拦','../agent-allocation-audit-20261122/latest-findings.zh.md、work-amplification-findings.zh.md'),
('准备阶段小实验与已发布处理','../agent-allocation-repair-20261122/、../efficiency-repair-20261122/slow-case-rca.zh.md'),
('每步评分的边界与真实负结果','/Users/pku1727/Desktop/ide/过程奖励/reports/score-repair-results.md、experiments/process-feedback/scoring-method.md'),
('方法机制参照','LLMCompiler，ICML 2024：https://proceedings.mlr.press/v235/kim24y.html；AgentProcessBench v2：https://arxiv.org/html/2603.14465v2；GenAI-Perf官方指标：https://github.com/triton-inference-server/perf_analyzer/blob/main/genai-perf/README.md#metrics。复用已有原文/项目方法审计，本轮未新增文献效果实验。')]
md=['# IDE效率全量历史审计（2026-11-23）','',intro,'',headline,'',measurement,'',limits,'','## 已定位的32类问题、候选与证据缺口','']
for f in findings:
    md += [f"### {f['id']}. {f['topic']}（{f['state']}）",'',f"证据：{f['evidence']}",'',f"根因或边界：{f['cause']}",'',f"处理：{f['action']}",'']
md += ['## 如何让每轮更有效','',strategy,'','|阶段|判断什么|避免什么|','|---|---|---|']+[f'|{a}|{b}|{c}|' for a,b,c in methods]
md += ['','## 本轮修改与验证','',proof,'','## 来源与复算','']+[f'- {a}：{b}' for a,b in sources]
md += ['','复算：python3 scripts/summarize-roundtrip-audit.py。重新采集本地：python3 scripts/audit-roundtrip-history.py --out docs/roundtrip-audit-20261123/local.json.gz。远端采集只读指定的既有IDE根目录，连接退出码见remote-collection.json。','']
(out/'report.zh.md').write_text('\n'.join(md))
esc=html.escape
sections=''.join(f'<article><h2>{f["id"]}. {esc(f["topic"])}</h2><p><b>证据</b> {esc(f["evidence"])}</p><p><b>为什么</b> {esc(f["cause"])}</p><p><b>怎么改</b> {esc(f["action"])}</p><p class="state">{esc(f["state"])}</p></article>' for f in findings)
method_html='<table><tr><th>阶段</th><th>判断什么</th><th>避免什么</th></tr>'+''.join('<tr>'+''.join('<td>'+esc(s)+'</td>' for s in row)+'</tr>' for row in methods)+'</table>'
(out/'report.html').write_text('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>IDE为什么慢</title><style>body{font:20px/1.7 system-ui,sans-serif;max-width:1080px;margin:40px auto;padding:0 24px;color:#182230;background:#fafafa}h1{font-size:36px}h2{font-size:25px;margin:0 0 14px}article{padding:28px 0;border-bottom:1px solid #ccd3db}p{margin:12px 0}.state{color:#45617b}table{border-collapse:collapse}td,th{border:1px solid #ccd3db;padding:14px;text-align:left;vertical-align:top}</style><h1>IDE为什么慢</h1><p>'+esc(intro)+'</p><p>'+esc(headline)+'</p><p>'+esc(measurement)+'</p>'+sections+'<article><h2>怎样让每轮更有效</h2><p>'+esc(strategy)+'</p>'+method_html+'</article><article><h2>本轮修复</h2><p>'+esc(proof)+'</p></article><article><h2>统计范围</h2><p>'+esc(limits)+'</p><p>完整项目目录与分母见projects.csv；原事件定位保留在压缩审计数据中。</p></article></html>')
print(json.dumps({'findings':len(findings),'roots':summary['candidateRoots'],'runs':summary['runs'],'rounds':len(rounds),'readFailures':len(summary['readFailures']),'report':str(out/'report.html')},ensure_ascii=False))

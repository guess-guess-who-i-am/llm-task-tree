# 按证据复验
在已结束运行的并行面板点「按证据复验」，选择已核对的 JSON 摘要。文件由本轮核验人填写，勿包含旧对话、凭据、患者数据或完整日志；选中的摘要会交给该任务树配置的模型。示例（提交号需替换）：

```json
{
  "revision": "0123456789012345678901234567890123456789",
  "criteria": [{"id": "launch", "requirement": "两个部署入口使用同一发行镜像且均完成冒烟测试"}],
  "evidence": [{
    "id": "smoke",
    "criterionId": "launch",
    "revision": "0123456789012345678901234567890123456789",
    "result": "passed",
    "observation": "发布回执确认构建来源为指定提交；两个入口使用同一镜像；分别通过冒烟。请附具体核对结果或可追溯的回执编号。"
  }]
}
```

接口：POST /api/codex/parallel/{runId}/evidence-recheck；200 返回独立 receipt，原运行状态和分支状态不变。每次选择一个已整合的 Git 提交（本地分支或标签可达的提交也可以，即使当前 HEAD 走的是另一条发布线）。服务核对提交及证据的版本声明一致；实际构建和测试来源由摘要提供者核验。清单最多 16 KiB，只保留决定性证据。证据状态可为 passed、failed、unverified。缺证据、模型不可用或回执不完整显示待继续；复验可再发起。相同且已通过的清单复用旧回执。回执按原运行保存，包含清单摘要指纹、版本、判定、条款与证据编号；摘要原件留在使用方。

设计依据：[Argo retry](https://argo-workflows.readthedocs.io/en/latest/cli/argo_retry/) 允许仅重跑失败步骤；[GitHub Actions reruns](https://docs.github.com/actions/managing-workflow-runs/re-running-workflows-and-jobs) 区分固定版本的重跑和重新启动运行。[Durable Functions: Semantics for Stateful Serverless](https://doi.org/10.1145/3485510) 讨论利用执行历史恢复状态；本功能选择复用已交付成果和新证据，避免回放历史对话。

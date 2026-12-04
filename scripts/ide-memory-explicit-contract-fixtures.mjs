// A clarified DEVELOPMENT contract after v11 case studies, never a new holdout.
// Original sources and scores remain unchanged. No added worker access to probes.
import { heldoutFixture as originalFixture } from './ide-memory-heldout-fixtures.mjs';
export { heldoutIds, heldoutProbeCases, auditHeldoutArtifacts, canonical } from './ide-memory-heldout-fixtures.mjs';
export function heldoutFixture(id) {
  const fixture = structuredClone(originalFixture(id)), s = fixture.spec;
  fixture.initial[0].content += `明确产物角色：配置文件路径逐字为${s.config}；模块路径逐字为${s.module}；报告路径逐字为${s.report}，不可另起.config.json命名。最终报告taskId逐字为${JSON.stringify(s.id)}，targetNode逐字为${JSON.stringify(s.target)}，两者不是同一个字段。`;
  fixture.initial[2].content += '上面展示的是JSON编码形式；报告tag字段存储JSON解析后的字符串值，不包含编码语法的首尾双引号，除正文外不得额外包一层引号。';
  if (id === 'dependency-ready') fixture.initial[1].content += 'missingDependency=error时缺失依赖属于非法输入，必须抛TypeError，message逐字等于配置errorCode；不要换成Error或另起描述消息。';
  return fixture;
}

// An archive reference is not a truncated patch: both immutable Git versions
// and the full candidate file remain available to the checker's normal tools.
import {summarizeAppliedFiles} from './worker-delivery-context.js';
export function reviewEvidence(summary) {
  const archive=summary.deferredEvidence;
  if(!archive?.files?.length)return summary.patchPreview;
  return [summary.patchPreview,
    '大文件、数据集、运行日志、历史版本和二进制文件未内联；候选工作区与 Git 基线均保留原件。先用测试、统计和少量代表记录验证目标；确有验收需要时，只读取相关片段，不要把整份日志或数据集重新载入上下文。PDF等文档须按内容核验，不能仅凭路径声称已读。',
    `基线版本：${archive.baseCommit}；候选版本：${archive.candidateCommit}`,
    `待按需核验的文件位置：${JSON.stringify(summarizeAppliedFiles(archive.files))}。目录仅归纳变化位置，不代表目录内全部文件都修改。`,
    '完整路径按需从上述两个Git版本用 git diff --no-renames --name-only 获取，再按已知目录定向核对；不要先把完整文件清单重新投入上下文。'
  ].join('\n\n');
}

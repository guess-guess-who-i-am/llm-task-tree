// Chat Completions wire contract. /models lists IDs, not supported effort levels.
export const REASONING_EFFORTS = ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const REASONING_LABELS = ['模型默认（不发送参数）', 'none · 不推理', 'minimal · 最少', 'low · 低', 'medium · 中', 'high · 高', 'xhigh · 很高', 'max · 最高'];

export function normalizeReasoningEffort(value, { inherit = false } = {}) {
  if (typeof value !== 'string' || !(REASONING_EFFORTS.includes(value) || inherit && value === 'inherit')) {
    throw new Error(`推理强度必须是 ${[...(inherit ? ['inherit'] : []), ...REASONING_EFFORTS].join('、')}`);
  }
  return value;
}

export function reasoningRequestFields(effort = 'auto') {
  return normalizeReasoningEffort(effort) === 'auto' ? {} : { reasoning_effort: effort };
}

export function reasoningLabel(effort) {
  return effort && effort !== 'auto' ? `推理强度 ${effort}` : '推理强度：模型默认（未指定）';
}

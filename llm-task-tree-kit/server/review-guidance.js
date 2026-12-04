// Supplemental user requirements are instructions, not a preview of evidence.
// Preserve their order and full text; a repeated directive may reinstate it.
export function reviewGuidanceText(messages) {
  return (Array.isArray(messages) ? messages : []).map(message => {
    const value=typeof message==='string'?message:message?.content;
    return typeof value==='string'?value.trim():Array.isArray(value)
      ?value.filter(part=>part?.type==='text').map(part=>part.text||'').join('\n').trim():'';
  }).filter(Boolean).join('\n\n');
}

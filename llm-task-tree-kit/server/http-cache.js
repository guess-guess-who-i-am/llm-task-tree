import {createHash} from 'node:crypto';

// The tree view is polled continuously while agents edit it, and a poll that
// brings no change should cost no payload. A weak validator over the content
// the client actually renders is enough: the client re-reads on any real edit.
export function contentEtag(parts){
  const hash=createHash('sha256');
  for(const part of parts)hash.update(String(part??'').length+':').update(String(part??''));
  return `W/"${hash.digest('hex').slice(0,32)}"`;
}

export function isNotModified(req,etag){
  const header=String(req?.headers?.['if-none-match']||'').trim();
  if(!header)return false;
  // A proxy or browser may send a comma-separated list, and a weak comparison
  // ignores only the W/ prefix, not the value.
  return header.split(',').some(candidate=>candidate.trim().replace(/^W\//,'')===etag.replace(/^W\//,''));
}

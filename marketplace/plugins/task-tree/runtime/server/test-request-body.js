// Test fixtures read a request body as text. Reading with `text += chunk`
// corrupts any multi-byte character that straddles two network chunks, which
// silently rewrites the JSON a test is asserting about. Decode across chunk
// boundaries instead.
import {StringDecoder} from 'node:string_decoder';

export async function readRequestText(request) {
  const decoder=new StringDecoder('utf8');
  let text='';
  for await (const chunk of request) text+=decoder.write(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk));
  return text+decoder.end();
}

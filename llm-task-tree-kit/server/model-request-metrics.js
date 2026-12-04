// Structural counts only. No prompt, image URL or generated text is retained.
// Image bytes are encoded URL bytes, never an estimate of visual token cost.
export function userInputMetrics(messages){
 let userImageCount=0,userImageBytes=0,userTextBytes=0;
 for(const message of messages){
  if(message.role!=='user')continue;
  if(typeof message.content==='string'){userTextBytes+=Buffer.byteLength(message.content);continue;}
  if(!Array.isArray(message.content))continue;
  for(const block of message.content){
   if(block.type==='text'&&typeof block.text==='string')userTextBytes+=Buffer.byteLength(block.text);
   if(block.type==='image_url'&&typeof block.image_url?.url==='string'){
    userImageCount++;userImageBytes+=Buffer.byteLength(block.image_url.url);
   }
  }
 }
 return {userImageCount,userImageBytes,userTextBytes};
}

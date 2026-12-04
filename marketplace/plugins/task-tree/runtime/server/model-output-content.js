// Keep API text/image blocks visible through the existing durable text channel.
// The renderer understands Markdown images; never stringify blocks as [object Object].
export function modelOutputContent(content,images=[]){
 const image=block=>{
  if(!block||typeof block!=='object')return '';
  const url=typeof block.image_url==='string'?block.image_url:block.image_url?.url||block.url;
  return typeof url==='string'?`\n\n![生成的图片](<${url.replaceAll('>','%3E').replaceAll('<','%3C')}>)\n\n`:'';
 };
 const text=Array.isArray(content)?content.map(block=>{
  if(typeof block==='string')return block;
  if(['text','output_text'].includes(block?.type))return typeof block.text==='string'?block.text:'';
  if(['image_url','output_image','image'].includes(block?.type))return image(block);
  return '';
 }).join(''):typeof content==='string'?content:'';
 return text+(Array.isArray(images)?images.map(image).join(''):'');
}

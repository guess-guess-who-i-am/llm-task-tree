// Tool payload budget only: complete UTF-8 sources stay on disk. Continuations
// use 1-based lines and a 0-based UTF-16 column (never inside a surrogate pair).
export const TEXT_WINDOW_BYTES = 32 * 1024;
export const TEXT_WINDOW_PROPERTIES = {
 offset:{type:'integer',minimum:1,description:'First line, 1-based; supply with limit.'},
 limit:{type:'integer',minimum:1,description:'Maximum lines; default 2000. A response is at most 32 KiB.'},
 column:{type:'integer',minimum:0,description:'UTF-16 column in first line, 0-based; use nextRead exactly for long-line continuation.'}
};
export function textWindow(text,{path,offset=1,limit=2000,column=0}={}) {
 for(const [key,value,min] of [['offset',offset,1],['limit',limit,1],['column',column,0]])
  if(!Number.isSafeInteger(value)||value<min)throw new Error(`${key} must be an integer >= ${min}`);
 const lines=[0];for(let i=0;i<text.length;i++)if(text[i]==='\n')lines.push(i+1);
 if(offset>lines.length)throw new Error(`offset exceeds totalLines (${lines.length})`);
 const lineStart=lines[offset-1],lineEnd=(lines[offset]??text.length);
 if(column>lineEnd-lineStart || (lines[offset]!==undefined&&column===lineEnd-lineStart))throw new Error('column exceeds first line; use nextRead');
 const start=lineStart+column;
 const isLow=i=>i>0&&text.charCodeAt(i)>=0xdc00&&text.charCodeAt(i)<=0xdfff&&text.charCodeAt(i-1)>=0xd800&&text.charCodeAt(i-1)<=0xdbff;
 if(isLow(start))throw new Error('column splits a Unicode surrogate pair; use nextRead');
 const availableEnd=lines[Math.min(lines.length,offset-1+limit)]??text.length;
 let low=start,high=Math.min(availableEnd,start+TEXT_WINDOW_BYTES);
 while(low<high){const mid=Math.ceil((low+high)/2);if(Buffer.byteLength(text.slice(start,mid))<=TEXT_WINDOW_BYTES)low=mid;else high=mid-1;}
 let end=low;if(isLow(end))end--;
 const content=text.slice(start,end),complete=end===text.length;
 let nextLine=offset-1;while(nextLine+1<lines.length&&lines[nextLine+1]<=end)nextLine++;
 return {path,content,offset,column,totalLines:lines.length,complete,truncated:!complete,
  ...(!complete?{nextRead:{path,offset:nextLine+1,limit,column:end-lines[nextLine]}}:{})};
}

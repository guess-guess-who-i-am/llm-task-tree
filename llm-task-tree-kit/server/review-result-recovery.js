import {validateToolArguments} from './tool-arguments.js';

const judgmentFields=['verdict','reason','evidence','issues','goalSatisfied','advisories','blockedBy'];
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const pathParts=at=>/^arguments(?:\.[A-Za-z_][\w-]*|\[\d+\])+$/.test(at||'')
  ? [...at.slice(9).matchAll(/\.([A-Za-z_][\w-]*)|\[(\d+)\]/g)].map(match=>match[1]??Number(match[2])) : [];
const displayPath=parts=>parts.map((part,i)=>typeof part==='number'?`[${part}]`:`${i?'.':''}${part}`).join('');

// A repeated validator failure is evidence that repeating the whole output did
// not help. Change the actual generation contract, not only its prose. Never
// guess a missing value, drop findings, or turn a bad judgment into a pass.
export function createReviewResultRecovery(terminalTool) {
  const seen=new Set();
  let repair=null,lastDecoded;
  return {
    get mode(){return repair?.mode;},
    get actionRequired(){return repair?.mode==='judgment';},
    get instruction(){return repair?.mode==='field'
      ?`只提交 replacement，修正 ${displayPath(repair.parts)}；宿主保留其余原始字段、结论和证据，不重做取证。`
      :repair?'相同判定错误已重复：改用精简判定合同。必须实际补缺失取证或提交修正后的判定，不重复空叙述；不因未知改报通过。':'';},
    tool(){
      if(!repair)return terminalTool;
      const original=terminalTool.function;
      return {...terminalTool,function:{...original,
        description:this.instruction,
        parameters:repair.mode==='field'
          ?{type:'object',additionalProperties:false,required:['replacement'],properties:{replacement:repair.schema}}
          :{...original.parameters,properties:Object.fromEntries(judgmentFields.map(key=>[key,original.parameters.properties[key]]))}
      }};
    },
    decode(args){
      lastDecoded=null;
      validateToolArguments(this.tool().function.parameters,args);
      if(!repair)return args;
      const draft=structuredClone(repair.draft||{});
      if(repair.mode==='judgment')return lastDecoded={...draft,...args};
      let parent=draft;
      for(const part of repair.parts.slice(0,-1))parent=parent[part];
      parent[repair.parts.at(-1)]=args.replacement;
      return lastDecoded=draft;
    },
    reject(draft,error,{coreValid=false}={}){
      const key=error instanceof SyntaxError?'invalid-json':error.argumentPath||error.message;
      const repeated=seen.has(key);seen.add(key);
      const advanced=repair?.mode==='field'&&draft===lastDecoded;
      if(!repeated&&!advanced)return false;
      // A rejected replacement cannot change the locked base. Keep the typed
      // field contract until it is fixed; never reinterpret its partial payload
      // as an independent verdict.
      if(repair?.mode==='field'&&!advanced)return false;
      const parts=pathParts(error.argumentPath);
      let schema=terminalTool.function.parameters;
      for(const part of parts){
        schema=typeof part==='number'?schema?.items:schema?.properties?.[part];
      }
      // The parent must exist so the patch cannot invent an object/array shape.
      let parent=draft;
      for(const part of parts.slice(0,-1))parent=parent?.[part];
      if(coreValid&&parts.length&&schema&&isObject(draft)&&(isObject(parent)||Array.isArray(parent))){
        repair={mode:'field',parts,schema:structuredClone(schema),draft:structuredClone(draft)};
      }else{
        repair={mode:'judgment',draft:isObject(draft)?structuredClone(Object.fromEntries(Object.entries(draft)
          .filter(([key])=>Object.hasOwn(terminalTool.function.parameters.properties,key)))):{}};
      }
      return true;
    },
    clear(){repair=null;lastDecoded=null;seen.clear();}
  };
}

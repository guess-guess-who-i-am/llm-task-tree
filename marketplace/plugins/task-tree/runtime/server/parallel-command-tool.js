// An explicit independence contract, not shell parsing or inferred safety.
// Each child still goes through the runner's normal Hook/session/error path.
import {COMPLETION_REVIEW_READONLY_TOOLS} from './completion-review-readonly.js';
export const PARALLEL_COMMANDS_TOOL={type:'function',function:{name:'exec_commands',
  description:'一次并发执行一组已确认独立的命令（测试、目录盘点、搜索、下载等），减少串行模型往返。不共享可写文件、不依赖彼此结果；有依赖的命令用普通exec_command按序执行，原生高效批量接口优先。每条走全局Hook和独立命令会话；返回running不是成功，须用command_session取得最终回执。不要把for/&&串行脚本伪装成并发。',
  parameters:{type:'object',additionalProperties:false,required:['commands'],properties:{
    commands:{type:'array',minItems:2,items:{type:'object',additionalProperties:false,required:['id','command'],properties:{
      id:{type:'string',minLength:1,description:'本批唯一标识'},
      command:{type:'string',minLength:1},
      yieldMs:{type:'number',minimum:0,maximum:30000}
    }}}
  }}
}
};

export const REVIEW_VERIFICATION_BATCH_TOOL={type:'function',function:{name:'completion_review_verify_batch',
  description:'一次并发取回一组独立验收证据，减少模型往返。命令之间不依赖结果、不共享临时写入；有依赖时分批。每项明确选择testWorkspace：只读计算用false，Linux每项仍准备过滤后的只读快照，单纯查看已有回执优先用read_file；构建、写文件测试或浏览器服务用true，使用可写独立临时副本并允许本地服务，不合入；来源不自动复制，命令确需来源文件时每项用sourcePaths列出所需路径。每项仍经过全局Hook和沙箱，保留各自退出码、输出、sessionId。running不是验证通过，必须用completion_review_session取得最终回执；单项失败不取消其它独立核查。',
  parameters:{...PARALLEL_COMMANDS_TOOL.function.parameters,properties:{commands:{...PARALLEL_COMMANDS_TOOL.function.parameters.properties.commands,items:{...PARALLEL_COMMANDS_TOOL.function.parameters.properties.commands.items,required:['id','command','testWorkspace'],properties:{...PARALLEL_COMMANDS_TOOL.function.parameters.properties.commands.items.properties,testWorkspace:COMPLETION_REVIEW_READONLY_TOOLS[0].function.parameters.properties.testWorkspace,sourcePaths:COMPLETION_REVIEW_READONLY_TOOLS[0].function.parameters.properties.sourcePaths}}}}}
}};

export function commandBatchCalls(parentId,commands,toolName='exec_command'){
  const ids=new Set();
  for(const command of commands){
    if(!command.id.trim()||!command.command.trim()||ids.has(command.id))throw new Error('独立命令批次的id必须非空且唯一，命令不能留空；本批尚未启动');
    ids.add(command.id);
  }
  return commands.map(({id,command,yieldMs,testWorkspace,sourcePaths})=>({id:`${parentId}:${id}`,type:'function',function:{name:toolName,arguments:JSON.stringify({command,...(toolName==='exec_command'?{parallel:true}:{}),...(yieldMs===undefined?{}:{yieldMs}),...(toolName==='completion_review_verify'&&testWorkspace!==undefined?{testWorkspace}:{}),...(toolName==='completion_review_verify'&&sourcePaths!==undefined?{sourcePaths}:{})})}}));
}

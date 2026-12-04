import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {findChromium} from '../llm-task-tree-kit/server/graph-render.js';
const {chromium}=createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const root=path.resolve(import.meta.dirname,'..'),publicDir=path.join(root,'llm-task-tree-kit/public');
const evidence=path.join(root,'docs/node-order-20261109');await mkdir(evidence,{recursive:true});
const base=process.env.TEST_BASE_URL||'http://127.0.0.1:59297';
const sampleIds=Array.from({length:33},(_,i)=>i===0?'HOSP_HOME':i===1?'HOSP_ACCEPT':'MODULE_'+String(34-i));
const fixture='# LLM Task Graph\n## ROOT - 编号排序验证\n- Position: 100,70\n'+sampleIds.map((id,i)=>`## ${id} - ${String(i+1).padStart(2,'0')} 模块\n- Position: ${(33-i)*450},700\n- Size: 480,520\n`).reverse().join('')+'# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n'+sampleIds.map((id,i)=>`## E${i} - 子节点\n- Endpoints: ROOT,${id}\n`).join('');
const input=process.env.TEST_TREE_SNAPSHOT?JSON.parse(await readFile(process.env.TEST_TREE_SNAPSHOT,'utf8')):{markdown:fixture};
const registry={schema:'task-tree-registry/v1',activeMethod:'hospital-ctms',trees:[{id:'hospital-ctms',title:'编号排序验证',role:'method',path:'task-tree.md',editable:true,exists:true}]};
const browser=await chromium.launch({headless:true,executablePath:findChromium()});
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[],writes=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(!['GET','HEAD'].includes(request.method())){writes.push(url.pathname);return route.fulfill({json:{ok:true,versions:[]}});}
  if(url.pathname==='/api/tree')return route.fulfill({json:input});
  if(url.pathname==='/api/trees')return route.fulfill({json:registry});
  const file=url.pathname==='/'?'index.html':url.pathname.slice(1);
  if(!file.includes('..')){
   const content=await readFile(path.join(publicDir,file)).catch(()=>null);
   if(content){
    if(process.env.TEST_DEPLOYED_ASSETS==='1')return route.continue();
    return route.fulfill({body:content,contentType:file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'text/javascript'});
   }
  }
  if(url.pathname.startsWith('/api/'))return route.fulfill({json:{materials:[],runs:[],versions:[],events:[],agents:[],items:[],available:false}});
  return route.fulfill({status:404,body:''});
 });
 await page.goto(base+'/?tree=hospital-ctms',{waitUntil:'domcontentloaded'});
 await page.locator('.graphNode[data-node-id="HOSP_HOME"]').waitFor();
 if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
 const canvas=await page.evaluate(()=>nodes.filter(n=>/^\d/.test(n.title)).sort((a,b)=>a.x-b.x).map(n=>({id:n.id,title:n.title,x:n.x})));
 assert.equal(canvas.length,33);assert.deepEqual(canvas.map(n=>parseInt(n.title)),Array.from({length:33},(_,i)=>i+1));
 await page.evaluate(()=>openFocusLens('ROOT'));
 const lens=await page.locator('.focusLensRelations--after [data-focus-lens-node]').evaluateAll(items=>items.map(n=>n.dataset.focusLensNode));
 assert.deepEqual(lens,canvas.map(n=>n.id));
 await page.evaluate(()=>{currentFocusId='HOSP_HOME';nextFocusId='HOSP_ACCEPT';layoutAsTree({silent:true,skipFitView:true});});
 const focused=await page.evaluate(()=>nodes.filter(n=>/^\d/.test(n.title)).sort((a,b)=>a.x-b.x).map(n=>n.id));
 assert.deepEqual(focused,lens);
 await page.screenshot({path:path.join(evidence,(process.env.TEST_DEPLOYED_ASSETS==='1'?'deployed-':'')+(process.env.TEST_TREE_SNAPSHOT?'real-':'fixture-')+'lens.png')});
 await page.evaluate(()=>closeFocusLens({locate:false}));
 await page.screenshot({path:path.join(evidence,(process.env.TEST_DEPLOYED_ASSETS==='1'?'deployed-':'')+(process.env.TEST_TREE_SNAPSHOT?'real-':'fixture-')+'canvas.png')});
 assert.deepEqual(errors,[]);
 await writeFile(path.join(evidence,(process.env.TEST_DEPLOYED_ASSETS==='1'?'deployed-':'')+(process.env.TEST_TREE_SNAPSHOT?'real-':'fixture-')+'ui-verification.json'),JSON.stringify({canvas,lens,focusPreservedOrder:true,errors,interceptedWrites:writes},null,2));
 console.log('PASS: 33-module snapshot loads in numbered order; lens and focus layout agree; all writes intercepted');
}finally{await browser.close();}

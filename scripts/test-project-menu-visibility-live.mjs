// Read-only deployed regression: use the actual catalog, not a mocked response.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
const {chromium}=createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
const urls=process.argv.slice(2);
if(!urls.length)throw Error('Pass the deployed IDE URLs to verify');
const browser=await chromium.launch({headless:true});
try {
  await mkdir('artifacts',{recursive:true});
  for(const base of urls) {
    const response=await fetch(base+'/api/projects');assert.equal(response.status,200);
    const catalog=await response.json();
    assert.ok(catalog.projects.length,'real projects must remain visible');
    assert.ok(catalog.projects.some(p=>p.current&&p.root===catalog.current));
    assert.ok(!catalog.projects.some(p=>p.root.includes('/llm-task-tree-macos/test-runs/')),'internal benchmark fixtures leaked into catalog');
    const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/api/**',route=>['GET','HEAD','OPTIONS'].includes(route.request().method())?route.continue():route.abort('blockedbyclient'));
    await page.goto(base+'/?tree=method');
    await page.waitForFunction(()=>window.taskTreeBoot?.state==='ready');
    if(await page.locator('#projectOverviewDialog').evaluate(e=>e.open))await page.locator('#projectOverviewClose').click();
    await page.locator('#projectSwitchBtn').click();
    await page.waitForFunction(()=>!!document.querySelector('#projectMenu [data-project-root]'));
    const roots=await page.locator('#projectMenu [data-project-root]').evaluateAll(items=>items.map(e=>e.dataset.projectRoot));
    assert.deepEqual(new Set(roots),new Set(catalog.projects.map(p=>p.root)));
    assert.ok(!(await page.locator('#projectMenu').innerText()).includes('complex-w'));
    assert.deepEqual(errors,[]);
    const screenshot=`artifacts/project-menu-clean-${new URL(base).port}.png`;
    await page.screenshot({path:screenshot});
    console.log(JSON.stringify({base,projects:catalog.projects.map(p=>p.name),pageErrors:errors,screenshot}));
    await page.close();
  }
} finally {await browser.close();}

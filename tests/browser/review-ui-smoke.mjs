import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm, mkdir, access } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { parseBodySections } from '../../packages/dsh-plugin/dist/host/store/frontmatter-parse.js';

const root = process.cwd();
const browser =
    process.env.DSH_REVIEW_BROWSER ??
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
await access(browser).catch(() => {
    throw new Error('请通过 DSH_REVIEW_BROWSER 指定已安装的 Chromium/Edge 浏览器程序');
});
await mkdir(path.join(root, '.tmp'), { recursive: true });
const profile = await mkdtemp(path.join(root, '.tmp', 'edge-review-'));
const patch = ['a.ts', 'b.ts']
    .map(
        (name) =>
            `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+new\n`,
    )
    .join('');
const { sections } = parseBodySections(
    [
        '# 问题与影响',
        '- 第一项',
        '- 第二项',
        '',
        '# 根因',
        '**状态检查缺少同步**',
        '',
        '# 当前修复方案',
        '1. **统一状态流转**',
        '2. 补充测试',
        '',
        '<div data-raw-html>原始 HTML</div>',
        '',
        '# 验证证据',
        '```sh',
        '# 保留命令注释',
        '  npm test',
        '```',
    ].join('\n'),
);
const bootstrap = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {MemoryRouter,Routes,Route} from 'react-router-dom';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {CandidatePage} from './apps/web/src/views/CandidatePage.tsx';
import {FindingCard} from './apps/web/src/components/FindingCard.tsx';
import {UserContext} from './apps/web/src/components/Common.tsx';
const h=React.createElement;
const patch=${JSON.stringify(patch)};
const group={id:'2026-11/demo',findingId:'fixture-finding',title:'互斥方案',summary:'同一发现',owner:'张三',priority:'P2',issueKind:'repair',dependsOn:null,status:'open',pause:null,verification:null,resolution:null,decision:null,repairHints:[],recordRevision:2,updatedAt:'2026-11-17T00:00:00Z',hasFailedAttempt:false,allOptionsBanned:false,
    targetFiles:['a.ts'],baseRevision:'v1',repairPlan:'验证相关用例',options:[
        {optionId:'opt-a',patchId:2,title:'甲方案',tradeoff:'甲方案',confidence:0.9,banned:false},
        {optionId:'opt-b',patchId:2,title:'乙方案',tradeoff:'乙方案',confidence:0.8,banned:false}]};
const textPlan={...group,id:'2026-11/text-only',findingId:'text-finding',issueKind:'confirm',title:'纯文字方案',options:[]};
const status={controlToken:'control',configured:false,enabled:false,mode:'local',reviewIdentity:'',centerUrl:'',centralId:'',nodeId:'',phase:'stopped',nodeOnline:false,generation:1,hasCredentials:false,localAvailable:true,candidates:[],projects:[],logs:[]};
window.test={status,writes:0,cleanups:[],errors:[],root:createRoot(document.getElementById('review-mount'))};
window.addEventListener('error',event=>test.errors.push(String(event.error||event.message)));
window.__ModuleLoader__={load({factory}){factory(()=>React).apply({get(){},effect(callback){const clean=callback();if(clean)test.cleanups.push(clean)},locale:{register(){return()=>{}},bind(){return()=> '评审'}},slots:{inject(name,callback){const clean=callback();if(clean)test.cleanups.push(clean)},register(options,component){
    if(options.name==='main')test.view=component;
    if(options.name==='sidebar.panellist'){
        const entry=document.createElement('button');
        entry.textContent=options.label();
        entry.onclick=()=>test.mountReview();
        document.getElementById('global-nav').append(entry);
        return()=>entry.remove();
    }
}}})}};
window.fetch=async(url,init={})=>{
    let value;
    if(String(url).endsWith('/connection/progress')){
        value=status.runtimeProgress??null;
    }else if(String(url).includes('/connection/candidates')){
        value={candidates:status.candidates};
    }else if(String(url).includes('/connection')){
        if(init.method==='POST'){
            test.writes++;
            const body=JSON.parse(init.body||'{}');
            if(String(url).endsWith('/forget')){
                status.savedConnections=status.savedConnections.filter(connection=>connection.centralId!==body.centralId);
                if(status.centralId===body.centralId)Object.assign(status,{enabled:false,phase:'stopped',nodeOnline:false,centerUrl:'',centralId:'',nodeId:''});
            }else if(String(url).includes('/apply')){
                status.phase='starting';
                if(body.confirmRuntimeDownload){
                    status.runtimeProgress={stage:'downloading',received:524288,total:1048576};
                    await new Promise(resolve=>{test.completeDownload=resolve});
                    delete status.runtimeProgress;
                    delete status.localRuntimeDownload;
                    status.localAvailable=true;
                }else await new Promise(resolve=>setTimeout(resolve,120));
                const target=status.savedConnections?.find(connection=>connection.centralId===body.savedCentralId);
                Object.assign(status,{configured:true,enabled:true,phase:'ready',nodeOnline:true,reviewIdentity:body.reviewIdentity,centerUrl:'http://127.0.0.1:40000',centralId:'central',nodeId:'node'},
                    target?{...target,mode:'external',generation:status.generation+1}:{});
            }
        }
        value={...status};
    }else if(test.auditFixture && String(url).includes('/api/health')){
        value={configured:true,repoRoot:test.auditRepoRoot??'/test/repo',owner:'tester',counts:{}};
    }else if(test.auditFixture && String(url).includes('/api/settings')){
        value={settings:{owner:'tester'},validation:{ok:true,errors:[]}};
    }else if(test.auditFixture && String(url).includes('/api/queue')){
        value={configured:true,items:[],errors:[],counts:{},currentBase:'commit',auditLease:{auditId:'20261119-120000-repo',state:'releasable',createdAt:'2026-11-19T12:00:00Z',baseRevision:'commit'}};
    }else if(String(url).includes('/api/findings')){
        value={findings:test.reviewFindings ? [textPlan] : [],errors:[]};
    }else if(test.auditFixture && String(url).includes('/api/audit/session')){
        value={sessionId:'audit-child',auditId:'20261119-120000-repo',job:{id:'auto-check',type:'audit',status:'running',startedAt:'2026-11-19T12:00:00Z',log:[]}};
    }else if(test.auditFixture && String(url).includes('/api/audit/finalize')){
        test.manualFinalizes=(test.manualFinalizes||0)+1;
        value={job:{id:'format-check',type:'audit',status:'running',startedAt:'2026-11-19T12:00:00Z',log:[]}};
    }else if(test.auditFixture && ['/api/jobs/format-check','/api/jobs/auto-check'].some(route=>String(url).includes(route))){
        value={id:String(url).includes('/auto-check')?'auto-check':'format-check',type:'audit',status:'succeeded',startedAt:'2026-11-19T12:00:00Z',log:[],result:{
            status:'ABORTED',message:'正式审查档案校验失败，未提交本轮产物',
            dataValidation:[
                {path:'.ai-review/2026-11/bad/review.md',errors:['owner 是必填字段，不得缺省']},
                {path:'.ai-review/2026-11/ok/review.md',errors:[]},
                {path:'.ai-review/audits/20261119-120000-repo/audit.md',errors:['previous_audit 是必填字段，不得缺省']},
            ],
        }};
    }else if(String(url).includes('/candidate?')){
        const params=new URL(String(url),location.href).searchParams;
        const id=params.get('id')||'2026-11/demo';
        const optionId=params.get('optionId')||'opt-a';
        const options=[
            {id:'opt-a',title:'甲方案',summary:'甲方案修复',reason:'原因 A',tradeoff:'甲方案',confidence:0.9,currentPatch:2,gateChecks:['npm run typecheck']},
            {id:'opt-b',title:'乙方案',summary:'乙方案修复',reason:'原因 B',tradeoff:'乙方案',confidence:0.8,currentPatch:2,gateChecks:['npm run typecheck']},
        ];
        const selectedOption=options.find(opt=>opt.id===optionId)||options[0];
        const patches=[
            {id:1,optionId:selectedOption.id,patch:'001.patch',baseRevision:'v1',author:'ai',sha256:'0'.repeat(64),createdAt:'2026-11-17T00:00:00Z'},
            {id:2,optionId:selectedOption.id,patch:'002.patch',baseRevision:'v1',author:'ai',sha256:'1'.repeat(64),createdAt:'2026-11-17T00:00:00Z'},
        ];
        value={data:{selection:{optionId:selectedOption.id,patchId:2},selectedOption,selectedPatch:patches[1],selectedPatchBanned:false,candidate:{id,meta:{title:selectedOption.id==='opt-b'?'乙方案候选':'Demo',owner:'张三',status:'open',pause:null,verification:null,resolution:null,issueKind:'repair',priority:'P2',recordRevision:2,updatedAt:'2026-11-17T00:00:00Z',humanDecisions:[],comments:[],options,patches,repairAttempts:[],approval:null,approvalHistory:[],...(test.reviewFindings?{findingId:group.findingId}:{})},sections:{...${JSON.stringify(sections)},...(test.emptySolution ? {solution:""} : {})},humanJudgmentDeclared:true,humanJudgment:[]},patchText:patch,comments:[],validation:[],isBaseBehind:false,...(test.reviewFindings?{finding:group}:{})}};
    }else if(String(url).includes('/diff?')) value={data:{unifiedDiff:patch}};
    else if(String(url).endsWith('/users')) value={users:[]};
    else if(String(url).includes('/commands') && init.method==='POST'){test.approvalRequest=JSON.parse(init.body);value={command:{commandId:'new-approval'}};}
    else value={project:{projectId:'project-a',name:'Demo',target:'main',vcsType:'git'},writable:true,vcsSnapshot:'v1',freshness:'synced',online:true,snapshot:{findingWorkflow:true}};
    return new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
};
test.mountReview=()=>flushSync(()=>test.root.render(h(test.view)));
test.hideReview=()=>flushSync(()=>test.root.render(null));
test.mountCandidate=()=>{
    test.queryClient=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
    test.candidateRoot=createRoot(document.getElementById('candidate-mount'));
    test.candidateRoot.render(h(QueryClientProvider,{client:test.queryClient},h(UserContext.Provider,{value:{userId:'user-a',username:'local',reviewIdentity:'张三'}},h(MemoryRouter,{initialEntries:['/projects/project-a/candidates/2026-11/demo']},h(Routes,null,h(Route,{path:'/projects/:projectId/candidates/*',element:h(CandidatePage)}))))));
};
test.mountTextPlan=()=>test.candidateRoot.render(h(QueryClientProvider,{client:test.queryClient},h(UserContext.Provider,{value:{userId:'user-a',username:'local',reviewIdentity:'张三'}},h(MemoryRouter,null,
    h(FindingCard,{finding:textPlan,projectId:'project-a',writable:true})))));
`;
const bundled = await build({
    stdin: { contents: bootstrap, resolveDir: root, loader: 'tsx' },
    bundle: true,
    write: false,
    outfile: path.join(root, '.tmp/browser.js'),
    format: 'iife',
    jsx: 'automatic',
});
const js = bundled.outputFiles.find((file) => file.path.endsWith('.js')).text;
const css = bundled.outputFiles.find((file) => file.path.endsWith('.css'))?.text ?? '';
const client = await readFile(path.join(root, 'packages/dsh-plugin/dist/client.js'), 'utf8');
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
<nav id="global-nav"></nav><main id="review-mount"></main>
<div data-conversation-scroll id="review-scroll"><div data-composer-seat id="seat" style="height:180px">Agent Loop 输入框和任务列表</div></div>
<div data-conversation-scroll id="other-scroll"><div data-composer-seat id="other-seat" style="height:80px">其他会话输入框</div></div>
<div id="candidate-mount"></div><script src="/bootstrap.js"></script><script src="/client.js"></script></body></html>`;
const server = createServer((req, res) => {
    const route =
        req.url === '/bootstrap.js'
            ? [js, 'text/javascript']
            : req.url === '/client.js'
              ? [client, 'text/javascript']
              : [html, 'text/html'];
    res.writeHead(200, { 'content-type': route[1] });
    res.end(route[0]);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const child = spawn(
    browser,
    [
        '--headless=new',
        '--no-first-run',
        '--disable-extensions',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        'about:blank',
    ],
    { windowsHide: true, stdio: 'ignore' },
);
let ws,
    nextId = 0;
const pending = new Map(),
    checks = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
    });
const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
};
const waitFor = async (expression) => {
    for (let turn = 0; turn < 80; turn++) {
        if (await evaluate(expression)) return;
        await pause(100);
    }
    const detail = await evaluate(
        `JSON.stringify({errors:test.errors,text:(document.querySelector('#candidate-mount')?.textContent||'').slice(0,400)})`,
    ).catch(() => '');
    throw new Error(`等待失败：${expression}${detail ? `\n${detail}` : ''}`);
};
const check = async (name, expression) => {
    const passed = Boolean(await evaluate(expression));
    checks.push({ name, passed });
    if (!passed) console.log('FAIL', name);
};
const click = (label) =>
    evaluate(
        `(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(label)});if(!b)throw Error('缺少按钮');b.click()})()`,
    );
try {
    let port;
    for (let turn = 0; turn < 80; turn++) {
        try {
            port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split(
                '\n',
            )[0];
            break;
        } catch {
            await pause(100);
        }
    }
    if (!port) throw new Error('Edge 未打开测试调试端口');
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    ws = new WebSocket(pages.find((page) => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
    });
    ws.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        const handler = pending.get(message.id);
        if (handler) {
            pending.delete(message.id);
            message.error
                ? handler.reject(new Error(message.error.message))
                : handler.resolve(message.result);
        }
    });
    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await send('Page.bringToFront');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await waitFor(`document.querySelector('#global-nav button')!==null`);
    await click('评审');
    await waitFor(`document.querySelector('input[aria-label="审核身份"]')!==null`);
    await check(
        '无会话时可从全局导航打开评审（无纯本地评审入口），聊天输入区不被改写',
        `document.querySelector('main .dcr-workbench') && ![...document.querySelectorAll('button')].some(button=>button.textContent==='本地评审') && document.getElementById('seat').offsetHeight===180 && document.getElementById('other-seat').offsetHeight===80`,
    );
    await evaluate(
        `test.hideReview();Object.assign(test.status,{localAvailable:false,localRuntimeDownload:{version:'0.1.0',size:1048576,url:'https://runtime.example.test/central.tgz',sha256:'a'.repeat(64)}});test.mountReview()`,
    );
    await waitFor(`document.querySelector('input[aria-label="审核身份"]')!==null`);
    await evaluate(
        `(()=>{const input=document.querySelector('input[aria-label="审核身份"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'张三');input.dispatchEvent(new Event('input',{bubbles:true}))})()`,
    );
    await waitFor(
        `[...document.querySelectorAll('button')].some(b=>b.textContent==='应用并启动'&&!b.disabled)`,
    );
    await click('应用并启动');
    await check(
        '页面内确认可获焦并显示下载包来源和大小',
        `document.activeElement.getAttribute('aria-labelledby')==='dcr-download-title' && document.body.textContent.includes('https://runtime.example.test/central.tgz') && document.body.textContent.includes('1.00 MiB') && test.writes===0`,
    );
    await click('取消');
    await check(
        '取消下载保留身份草稿且没有启动请求',
        `test.writes===0 && document.body.textContent.includes('已取消，未开始下载') && document.querySelector('input[aria-label="审核身份"]').value==='张三'`,
    );
    await click('应用并启动');
    await click('下载并启动');
    await waitFor(`document.querySelector('progress')?.value===524288`);
    await check(
        '启动请求等待期间显示实际下载字节数',
        `document.querySelector('progress')?.max===1048576 && document.body.textContent.includes('已下载 0.50 MiB / 1.00 MiB')`,
    );
    await evaluate('test.completeDownload()');
    await waitFor(`document.body.textContent.includes('中央已连接')`);
    await check(
        '成功转为摘要且只应用一次',
        `test.writes===1&&!document.querySelector('input')&&![...document.querySelectorAll('button')].some(b=>b.textContent==='应用并启动')`,
    );
    await click('修改连接');
    await check(
        '未变配置禁止再次应用',
        `[...document.querySelectorAll('button')].find(b=>b.textContent==='应用更改').disabled`,
    );
    await check(
        '已初始化的本机身份展示为摘要',
        `!document.querySelector('input[aria-label="审核身份"]') && document.body.textContent.includes('本机审核身份')`,
    );
    await click('取消修改');
    await evaluate('test.hideReview()');
    await check(
        '切回聊天时评审卸载，输入区可用',
        `!document.querySelector('main .dcr-workbench')&&document.getElementById('seat').offsetHeight===180`,
    );
    await click('评审');
    await waitFor(`document.body.textContent.includes('中央已连接')`);
    await evaluate(
        `test.status.savedConnections=[{centralId:'external-a',label:'团队中央',centerUrl:'https://team.example.test/',nodeId:'team-node'}]`,
    );
    await click('刷新连接');
    await waitFor(`document.querySelector('button[aria-label="切换到 团队中央"]')!==null`);
    await evaluate(`document.querySelector('button[aria-label="切换到 团队中央"]').click()`);
    await waitFor(
        `test.writes===2 && document.body.textContent.includes('https://team.example.test/') && document.querySelector('main h2')?.textContent==='团队中央'`,
    );
    await check(
        '切换已保存中央不打开编辑表单',
        `!document.querySelector('input[aria-label="中央地址"]')`,
    );
    await click('删除当前配置');
    await check(
        '删除当前连接先聚焦确认区域',
        `test.writes===2 && document.activeElement.getAttribute('aria-labelledby')==='dcr-delete-connection-title'`,
    );
    await click('确认停止并删除');
    await waitFor(`document.body.textContent.includes('未选择中央连接')`);
    await check(
        '删除后仍可添加连接且本地评审入口保持隐藏',
        `test.writes===3 && [...document.querySelectorAll('button')].some(button=>button.textContent==='添加连接') && ![...document.querySelectorAll('button')].some(button=>button.textContent==='本地评审')`,
    );
    await evaluate(
        'test.root.unmount();for(const clean of test.cleanups.reverse())clean();test.mountCandidate()',
    );
    await check(
        '卸载移除入口和样式，聊天输入区可用',
        `document.getElementById('seat').offsetHeight===180&&!document.querySelector('style[data-dsh-code-review], #global-nav button')`,
    );
    await waitFor(`document.body.textContent.includes('方案与证据')`);
    await check(
        '问题描述渲染无序列表',
        `[...document.querySelectorAll('#candidate-mount article ul > li')].map(item=>item.textContent).join(',')==='第一项,第二项'`,
    );
    await check(
        '根本原因、修复方案渲染加粗和有序列表',
        `[...document.querySelectorAll('#candidate-mount article strong')].map(item=>item.textContent).join(',')==='状态检查缺少同步,统一状态流转' && document.querySelectorAll('#candidate-mount article ol > li').length===2`,
    );
    await check(
        '验证证据渲染代码块并保留注释和缩进',
        `document.querySelector('#candidate-mount article pre > code.language-sh')?.textContent==='# 保留命令注释\\n  npm test\\n'`,
    );
    await check(
        '原始 HTML 不渲染',
        `!document.querySelector('[data-raw-html]') && !document.querySelector('#candidate-mount').textContent.includes('原始 HTML')`,
    );
    await evaluate('test.emptySolution=true;test.queryClient.invalidateQueries()');
    await waitFor(
        `[...document.querySelectorAll('#candidate-mount article p')].some(item=>item.textContent==='未提供')`,
    );
    await click('代码差异');
    await waitFor(
        `document.querySelectorAll('#candidate-mount details:has(> summary > span)[open]').length===2`,
    );
    await evaluate(
        `document.querySelector('#candidate-mount details:has(> summary > span) summary').focus()`,
    );
    await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: '\r',
        unmodifiedText: '\r',
    });
    await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
    });
    await pause(200);
    await waitFor(`!document.querySelector('#candidate-mount details:has(> summary > span)').open`);
    await check(
        '键盘独立折叠且第二文件不受影响',
        `document.querySelectorAll('#candidate-mount details:has(> summary > span)')[1].open`,
    );
    await click('审核意见 · 0');
    await click('代码差异');
    await check(
        '切换审核标签保留折叠',
        `!document.querySelector('#candidate-mount details:has(> summary > span)').open`,
    );
    await evaluate('test.queryClient.invalidateQueries()');
    await pause(250);
    await check(
        '同范围刷新保留折叠',
        `!document.querySelector('#candidate-mount details:has(> summary > span)').open`,
    );
    await evaluate(
        `(()=>{const select=document.querySelector('#candidate-mount select');select.value='1';select.dispatchEvent(new Event('change',{bubbles:true}))})()`,
    );
    await waitFor(`document.querySelector('#candidate-mount details:has(> summary > span)')?.open`);
    await evaluate(
        `(()=>{const select=document.querySelector('#candidate-mount select');select.value='0';select.dispatchEvent(new Event('change',{bubbles:true}))})()`,
    );
    await pause(200);
    await check(
        '范围来回切换重新展开',
        `document.querySelector('#candidate-mount details:has(> summary > span)').open`,
    );
    await click('全部收起');
    await pause(150);
    await check(
        '批量收起全部文件',
        `[...document.querySelectorAll('#candidate-mount details:has(> summary > span)')].every(file=>!file.open)`,
    );
    await click('全部展开');
    await pause(150);
    await check(
        '批量展开全部文件',
        `[...document.querySelectorAll('#candidate-mount details:has(> summary > span)')].every(file=>file.open)`,
    );
    await evaluate('test.reviewFindings=true;test.queryClient.invalidateQueries()');
    await waitFor(`document.body.textContent.includes('乙方案')`);
    await click('批准并应用 (opt-a) →');
    await waitFor(
        `[...document.querySelectorAll('#candidate-mount button')].some(b=>b.textContent==='确认批准并交付')`,
    );
    await click('确认批准并交付');
    await waitFor('Boolean(test.approvalRequest)');
    await check(
        '中央批准经页内展开面板提交当前候选与所选方案补丁',
        `test.approvalRequest.payload.id==='2026-11/demo'&&test.approvalRequest.payload.optionId==='opt-a'&&test.approvalRequest.payload.patchId===2`,
    );
    await evaluate('test.mountTextPlan()');
    await waitFor(`document.querySelector('#candidate-mount').textContent.includes('纯文字方案')`);
    await check(
        '中央纯文字方案没有审批入口',
        `(()=>{const text=document.querySelector('#candidate-mount').textContent;return text.includes('接受现状')&&text.includes('人工接手')&&!text.includes('批准并应用')})()`,
    );
    await check('浏览器无异常', `test.errors.length===0`);
    console.log(JSON.stringify(checks, null, 2));
    await writeFile(
        path.join(root, '.tmp/review-ui-browser-result.json'),
        JSON.stringify(checks, null, 2),
    );
    if (checks.some((check) => !check.passed)) process.exitCode = 1;
} finally {
    if (ws?.readyState === WebSocket.OPEN) {
        await send('Browser.close').catch(() => {});
        ws.close();
    }
    await pause(1000);
    if (child.exitCode === null) child.kill();
    await new Promise((resolve) => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundleSource = readFileSync(path.join(root, 'packages/dsh-plugin/dist/client.js'), 'utf8');

function transpileClientModule(relPath) {
    const source = readFileSync(path.join(root, relPath), 'utf8');
    const js = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod = { exports: {} };
    const ctx = vm.createContext({
        exports: mod.exports,
        module: mod,
        require: () => ({}),
        URL,
        URLSearchParams,
    });
    vm.runInContext(js, ctx, { filename: relPath });
    return mod.exports;
}

const clientTypes = transpileClientModule('packages/dsh-plugin/src/client/types.ts');
const auditFlowMod = transpileClientModule('packages/dsh-plugin/src/client/use-audit-flow.ts');

function textOf(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    return textOf(node.children);
}

function collectNodes(node, out = []) {
    if (node == null || typeof node === 'boolean') return out;
    if (Array.isArray(node)) {
        for (const item of node) collectNodes(item, out);
        return out;
    }
    if (typeof node === 'object') {
        out.push(node);
        collectNodes(node.children, out);
    }
    return out;
}

function makeCandidateDetail(overrides = {}) {
    const id = overrides.id ?? '2026-11/sample-issue';
    const recordRevision = overrides.recordRevision ?? 1;
    const owner = overrides.owner ?? 'alice';
    const updatedAt = overrides.updatedAt ?? '2026-12-01T01:00:00Z';
    const status = overrides.status ?? 'pending';
    const humanDecisions = overrides.humanDecisions ?? [
        { id: 'd1', question: '确认向后兼容性' },
        { id: 'd2', question: '确认回滚预案' },
    ];
    const patchText = [
        'diff --git a/src/foo.ts b/src/foo.ts',
        '--- a/src/foo.ts',
        '+++ b/src/foo.ts',
        '@@ -1,2 +1,2 @@',
        '-export const value = 1;',
        '+export const value = 2;',
    ].join('\n');
    const option = {
        id: 'opt-a',
        title: '方案 A',
        summary: '更新导出常量',
        reason: '修复默认值',
        tradeoff: '无',
        confidence: 90,
        currentPatch: 1,
        gateChecks: ['npm run typecheck'],
    };
    const patch = {
        id: 1,
        optionId: 'opt-a',
        patch: '001.patch',
        baseRevision: 'abc1234567890',
        sha256: 'a'.repeat(64),
        author: 'ai',
        createdAt: '2026-12-01T00:00:00Z',
    };
    return {
        selection: { optionId: 'opt-a', patchId: 1 },
        selectedOption: option,
        selectedPatch: patch,
        selectedPatchBanned: false,
        candidate: {
            id,
            month: '2026-11',
            slug: id.split('/')[1] ?? 'sample-issue',
            dirPath: `.ai-review/${id}`,
            reviewPath: `.ai-review/${id}/review.md`,
            meta: {
                schemaVersion: 1,
                findingId: `f-${id}`,
                issueKind: 'repair',
                dependsOn: null,
                title: overrides.title ?? '示例审查问题',
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt,
                owner,
                module: 'core',
                priority: 'P1',
                tags: ['core'],
                status,
                ticket: null,
                recordRevision,
                targetFiles: ['src/foo.ts'],
                humanDecisions,
                patches: [patch],
                options: [option],
                repairAttempts: [],
                comments: [],
                approval: null,
                approvalHistory: [],
                commitMessage: null,
            },
            sections: {
                problem: '问题描述',
                rootCause: '根因分析',
                solution: '修复方案说明',
                humanJudgment: '',
                evidence: '验证证据',
                history: '',
            },
            humanJudgment: [],
            humanJudgmentDeclared: true,
        },
        currentBase: 'abc1234567890',
        isBaseBehind: false,
        patchText,
        patchStats: { files: 1, additions: 1, deletions: 1, entries: [] },
        patchPaths: ['src/foo.ts'],
        comments: [],
        validation: [],
        revisionStats: {},
        canAct: overrides.canAct ?? true,
        me: 'alice',
    };
}

function createLocalAppHarness(handlers) {
    let current = null;
    let dirty = false;
    let tree = null;
    let view = null;
    const components = new Map();
    const effects = [];
    const intervals = [];
    const requests = [];
    const sameDeps = (a, b) =>
        a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

    const react = {
        createElement: (type, props, ...children) => ({
            type,
            props: props ?? {},
            children: children.flat(Infinity),
        }),
        useState(initial) {
            const owner = current;
            const idx = owner.index++;
            if (!(idx in owner.hooks)) {
                owner.hooks[idx] = typeof initial === 'function' ? initial() : initial;
            }
            return [
                owner.hooks[idx],
                (next) => {
                    owner.hooks[idx] = typeof next === 'function' ? next(owner.hooks[idx]) : next;
                    dirty = true;
                },
            ];
        },
        useRef(initial) {
            const [ref] = react.useState(() => ({ current: initial }));
            return ref;
        },
        useMemo(factory, deps) {
            const owner = current;
            const idx = owner.index++;
            if (!sameDeps(owner.hooks[idx]?.deps, deps)) {
                owner.hooks[idx] = { deps, value: factory() };
            }
            return owner.hooks[idx].value;
        },
        useCallback(fn, deps) {
            return react.useMemo(() => fn, deps);
        },
        useEffect(effect, deps) {
            const owner = current;
            const idx = owner.index++;
            if (!sameDeps(owner.hooks[idx]?.deps, deps)) {
                effects.push(() => {
                    owner.hooks[idx]?.cleanup?.();
                    owner.hooks[idx] = { deps, cleanup: effect() };
                });
            }
        },
        useLayoutEffect(effect, deps) {
            react.useEffect(effect, deps);
        },
        useReducer(reducer, initial) {
            const [value, setValue] = react.useState(initial);
            return [value, (action) => setValue((prev) => reducer(prev, action))];
        },
    };

    function renderNode(node, keyPath, seen) {
        if (node == null || typeof node === 'boolean') return node;
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) {
            return node.map((child, idx) => renderNode(child, `${keyPath}.${idx}`, seen));
        }
        if (typeof node.type === 'function') {
            const compKey = `${keyPath}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
            seen.add(compKey);
            let inst = components.get(compKey);
            if (!inst) {
                inst = { hooks: [], index: 0 };
                components.set(compKey, inst);
            }
            inst.index = 0;
            const prev = current;
            current = inst;
            let rendered;
            try {
                rendered = node.type(node.props);
            } finally {
                current = prev;
            }
            return renderNode(rendered, compKey, seen);
        }
        return {
            type: node.type,
            props: node.props,
            children: (node.children ?? []).map((child, idx) =>
                renderNode(child, `${keyPath}/${idx}`, seen),
            ),
        };
    }

    function commitRender() {
        for (let guard = 0; guard < 20; guard++) {
            dirty = false;
            const seen = new Set();
            tree = renderNode(react.createElement(view, {}), 'root', seen);
            for (const [key, inst] of [...components.entries()]) {
                if (!seen.has(key)) {
                    for (const h of inst.hooks) {
                        if (h && typeof h === 'object' && typeof h.cleanup === 'function') {
                            h.cleanup();
                        }
                    }
                    components.delete(key);
                }
            }
            const pending = effects.splice(0);
            for (const run of pending) run();
            if (!dirty && effects.length === 0) break;
        }
    }

    async function flush(rounds = 8) {
        for (let i = 0; i < rounds; i++) {
            commitRender();
            await new Promise((resolve) => setImmediate(resolve));
            commitRender();
        }
    }

    const registrations = new Map();
    const document = {
        baseURI: 'http://127.0.0.1:13889/',
        documentElement: { lang: 'zh' },
        head: { appendChild() {} },
        createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
        querySelectorAll: () => [],
    };
    const windowObj = {
        __ModuleLoader__: {
            load(reg) {
                registrations.set(reg.id, reg);
            },
        },
        addEventListener() {},
        removeEventListener() {},
    };

    const fetchImpl = async (rawUrl, init = {}) => {
        const url = new URL(String(rawUrl));
        const method = (init.method ?? 'GET').toUpperCase();
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({
            method,
            pathname: url.pathname,
            searchParams: Object.fromEntries(url.searchParams.entries()),
            body,
        });
        const response = await handlers({ method, url, body });
        const status = response?.status ?? 200;
        const json = response?.body ?? {};
        return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => JSON.stringify(json),
        };
    };

    let timerSeq = 1;
    const context = vm.createContext({
        window: windowObj,
        document,
        fetch: fetchImpl,
        URL,
        URLSearchParams,
        AbortController,
        console,
        setTimeout: (fn) => {
            const id = timerSeq++;
            void fn;
            return id;
        },
        clearTimeout() {},
        setInterval: (fn, ms) => {
            const id = timerSeq++;
            intervals.push({ id, fn, ms, cleared: false });
            return id;
        },
        clearInterval: (id) => {
            const entry = intervals.find((t) => t.id === id);
            if (entry) entry.cleared = true;
        },
    });

    vm.runInContext(bundleSource, context, { filename: 'dsh-code-review/client.js' });
    const plugin = registrations.get('dsh-code-review').factory(() => react);
    plugin.apply({
        locale: {
            register: () => () => {},
            bind: () => (k) => k,
        },
        effect: (cb) => cb(),
        get: () => undefined,
        slots: {
            inject: (_key, cb) => cb(),
            register: (opts, comp) => {
                if (opts.name === 'main') view = comp;
            },
        },
    });

    const api = {
        requests,
        flush,
        tree: () => tree,
        allNodes: () => collectNodes(tree),
        text: () => textOf(tree),
        findButton(label) {
            return collectNodes(tree).find(
                (n) => n.type === 'button' && textOf(n).trim() === label,
            );
        },
        findButtonMatching(pattern) {
            return collectNodes(tree).find(
                (n) => n.type === 'button' && pattern.test(textOf(n).trim()),
            );
        },
        async runActiveIntervals(ms) {
            const active = intervals.filter((t) => !t.cleared && (ms == null || t.ms === ms));
            for (const entry of active) {
                entry.fn();
            }
            await flush();
        },
        dispose() {
            for (const [, inst] of components) {
                for (const h of inst.hooks) {
                    if (h && typeof h === 'object' && typeof h.cleanup === 'function') {
                        h.cleanup();
                    }
                }
            }
            components.clear();
        },
    };
    return api;
}

test('P1-15 (AC-LOCK-01) unit: detailReducer freezes detail and bindingVersion on stale poll and resets only on open/rebind', () => {
    const { detailReducer, EMPTY_DETAIL_STATE } = clientTypes;
    const v1 = makeCandidateDetail({ recordRevision: 1, updatedAt: '2026-12-01T01:00:00Z' });
    const v2 = makeCandidateDetail({ recordRevision: 2, updatedAt: '2026-12-01T02:00:00Z' });
    const v3 = makeCandidateDetail({ recordRevision: 3, updatedAt: '2026-12-01T03:00:00Z' });

    let state = detailReducer(EMPTY_DETAIL_STATE, { type: 'open', id: v1.candidate.id });
    assert.equal(state.bindingVersion, 1);
    assert.equal(state.stale, false);

    state = detailReducer(state, { type: 'loaded', detail: v1 });
    assert.equal(state.stale, false);
    assert.equal(state.detail.candidate.meta.recordRevision, 1);
    assert.equal(state.guard.revision, 1);
    assert.equal(state.bindingVersion, 1);

    // 7s 轮询遇到 recordRevision 变化：进入 stale 且冻结 detail 与 bindingVersion
    state = detailReducer(state, { type: 'loaded', detail: v2 });
    assert.equal(state.stale, true);
    assert.equal(
        state.detail.candidate.meta.recordRevision,
        1,
        '过期轮询不得覆盖 state.detail，否则会触发草稿与人工判断重置',
    );
    assert.equal(state.guard.revision, 1);
    assert.equal(state.bindingVersion, 1);

    // 连续过期轮询仍保持冻结
    state = detailReducer(state, { type: 'loaded', detail: v3 });
    assert.equal(state.stale, true);
    assert.equal(state.detail.candidate.meta.recordRevision, 1);
    assert.equal(state.bindingVersion, 1);

    // 显式 rebind 推进 bindingVersion 并解锁，随后 loaded 绑定最新 detail
    state = detailReducer(state, { type: 'rebind' });
    assert.equal(state.stale, false);
    assert.equal(state.guard, null);
    assert.equal(state.bindingVersion, 2);

    state = detailReducer(state, { type: 'loaded', detail: v3 });
    assert.equal(state.stale, false);
    assert.equal(state.detail.candidate.meta.recordRevision, 3);
    assert.equal(state.guard.revision, 3);
});

test('P1-15 (AC-LOCK-01) UI: 7s stale poll preserves drafts, inline draft, human judgments, and approve panel while locking submit', async (t) => {
    let currentDetail = makeCandidateDetail({
        id: '2026-11/issue-a',
        recordRevision: 1,
        updatedAt: '2026-12-01T01:00:00Z',
    });
    const otherDetail = makeCandidateDetail({
        id: '2026-11/issue-b',
        title: '另一个问题',
        recordRevision: 1,
        updatedAt: '2026-12-01T01:00:00Z',
    });

    const harness = createLocalAppHarness(async ({ method, url }) => {
        if (url.pathname.endsWith('/connection')) {
            return {
                body: {
                    controlToken: 'tok',
                    configured: false,
                    enabled: false,
                    mode: 'local',
                    centerUrl: '',
                    centralId: '',
                    nodeId: '',
                    reviewIdentity: '',
                    phase: 'stopped',
                    nodeOnline: false,
                    generation: 1,
                    candidates: [],
                    projects: [],
                    logs: [],
                    hasCredentials: false,
                    localAvailable: true,
                    legacy: false,
                },
            };
        }
        if (url.pathname.endsWith('/health')) {
            return {
                body: {
                    app: 'dsh-code-review',
                    version: '0.3.0',
                    configured: true,
                    repoRoot: 'F:/repo',
                    owner: 'alice',
                    vcsType: 'git',
                    currentBase: 'abc1234567890',
                    diagnostics: [],
                    counts: { pending: 2 },
                },
            };
        }
        if (url.pathname.endsWith('/settings')) {
            return {
                body: {
                    configured: true,
                    settings: {
                        repoRoot: 'F:/repo',
                        owner: 'alice',
                        vcsType: 'git',
                        baseBranch: 'main',
                        runner: 'dsh',
                        dshCommand: '',
                        externalCommand: '',
                        autoFixOnFailure: true,
                        gateTimeoutMs: 600000,
                        syncBeforeApprove: true,
                        stageExecutors: [],
                    },
                    validation: { ok: true, errors: [], vcsType: 'git' },
                    suggestedOwner: 'alice',
                    runners: [],
                },
            };
        }
        if (url.pathname.endsWith('/queue')) {
            return {
                body: {
                    configured: true,
                    items: [
                        {
                            id: '2026-11/issue-a',
                            title: '示例审查问题',
                            priority: 'P1',
                            status: 'pending',
                            owner: 'alice',
                            recordRevision: currentDetail.candidate.meta.recordRevision,
                            createdAt: '2026-12-01T00:00:00Z',
                            updatedAt: currentDetail.candidate.meta.updatedAt,
                            tags: ['core'],
                            local: false,
                            localOnly: false,
                            options: [],
                        },
                        {
                            id: '2026-11/issue-b',
                            title: '另一个问题',
                            priority: 'P2',
                            status: 'pending',
                            owner: 'alice',
                            recordRevision: 1,
                            createdAt: '2026-12-01T00:00:00Z',
                            updatedAt: '2026-12-01T01:00:00Z',
                            tags: ['core'],
                            local: false,
                            localOnly: false,
                            options: [],
                        },
                    ],
                    errors: [],
                    currentBase: 'abc1234567890',
                    counts: { pending: 2 },
                    owner: 'alice',
                    me: 'alice',
                },
            };
        }
        if (url.pathname.endsWith('/findings')) {
            return { body: { findings: [], errors: [] } };
        }
        if (url.pathname.endsWith('/candidate')) {
            const id = url.searchParams.get('id');
            return { body: id === '2026-11/issue-b' ? otherDetail : currentDetail };
        }
        if (url.pathname.endsWith('/diff')) {
            return {
                body: {
                    mode: 'full',
                    unifiedDiff: currentDetail.patchText,
                    fromRevision: null,
                    toRevision: 1,
                    fromBase: null,
                    toBase: 'abc1234567890',
                    resolutionMode: null,
                    notes: [],
                },
            };
        }
        if (method === 'POST' && url.pathname.endsWith('/comments')) {
            currentDetail = makeCandidateDetail({
                id: '2026-11/issue-a',
                recordRevision: currentDetail.candidate.meta.recordRevision + 1,
                updatedAt: '2026-12-01T04:00:00Z',
            });
            return { body: { candidate: currentDetail.candidate, commit: { success: true } } };
        }
        return { body: {} };
    });
    t.after(() => harness.dispose());

    await harness.flush();
    // 进入本地评审标签页
    const localTab = harness.findButton('本地评审');
    assert.ok(localTab, '应显示本地评审入口');
    localTab.props.onClick();
    await harness.flush();

    // 打开候选详情
    const itemCard = harness
        .allNodes()
        .find((n) => n.props?.className === 'dcr-item' && textOf(n).includes('示例审查问题'));
    assert.ok(itemCard, '队列中应展示候选卡片');
    itemCard.props.onClick();
    await harness.flush();

    // 1. 填写 batchDrafts + general 草稿
    const generalBox = () =>
        harness
            .allNodes()
            .find(
                (n) =>
                    n.type === 'textarea' &&
                    typeof n.props?.placeholder === 'string' &&
                    (n.props.placeholder.includes('整体意见') ||
                        n.props.placeholder.includes('页面已过期')),
            );
    assert.ok(generalBox(), '应渲染总体意见输入框');
    generalBox().props.onChange({ target: { value: '草稿一：补异常分支' } });
    await harness.flush();
    harness.findButton('加入草稿').props.onClick();
    await harness.flush();
    generalBox().props.onChange({ target: { value: '草稿二：未入队总体意见' } });
    await harness.flush();

    // 2. 打开行内草稿并填写文本
    const plusBtn = harness.allNodes().find((n) => n.props?.className === 'dcr-plus');
    assert.ok(plusBtn, 'Diff 中应存在行内评论入口');
    plusBtn.props.onClick();
    await harness.flush();
    const inlineBox = () =>
        harness.allNodes().find((n) => n.type === 'textarea' && n.props?.autoFocus === true);
    assert.ok(inlineBox(), '应渲染行内意见编辑框');
    inlineBox().props.onChange({ target: { value: '行内评论草稿内容' } });
    await harness.flush();

    // 3. 展开审批面板并填写人工判断勾选与放弃理由
    const openApproveBtn = harness.findButtonMatching(/^批准并应用/);
    assert.ok(openApproveBtn, '应存在展开审批面板按钮');
    openApproveBtn.props.onClick();
    await harness.flush();
    const approveCard = () =>
        harness.allNodes().find((n) => n.props?.className === 'dcr-card dcr-approve');
    assert.ok(approveCard(), '审批面板应已展开');

    const approveCheckboxes = () =>
        collectNodes(approveCard()).filter(
            (n) => n.type === 'input' && n.props?.type === 'checkbox',
        );
    const approveWaives = () =>
        collectNodes(approveCard()).filter(
            (n) => n.type === 'input' && n.props?.placeholder === '放弃理由（选填）',
        );
    approveCheckboxes()[0].props.onChange({ target: { checked: true } });
    approveWaives()[1].props.onChange({ target: { value: '已线下核验可跳过' } });
    await harness.flush();

    // 4. 模拟其他窗口推进 recordRevision，然后触发 7s 后台轮询
    currentDetail = makeCandidateDetail({
        id: '2026-11/issue-a',
        recordRevision: 2,
        updatedAt: '2026-12-01T02:00:00Z',
    });
    await harness.runActiveIntervals(7000);

    // 断言：展示过期横幅，且所有草稿/人工判断/展开面板全部保留并锁定提交
    assert.match(harness.text(), /该问题已在其他窗口更新/);
    const reloadBtn = harness.findButton('重新加载并重绑');
    assert.ok(reloadBtn, '过期横幅必须提供重新加载并重绑按钮');

    assert.equal(generalBox().props.value, '草稿二：未入队总体意见', '总体意见草稿不得清空');
    assert.equal(generalBox().props.disabled, true, 'stale 态总体意见输入必须锁定');
    assert.match(harness.text(), /草稿一：补异常分支/, '批量草稿不得清空');
    assert.equal(harness.findButton('移除').props.disabled, true, 'stale 态批量草稿移除按钮应锁定');

    assert.ok(inlineBox(), '行内意见草稿卡片不得清空');
    assert.equal(inlineBox().props.value, '行内评论草稿内容', '行内意见文本不得清空');
    assert.equal(inlineBox().props.disabled, true, 'stale 态行内意见输入必须锁定');
    assert.equal(
        harness.findButton('提交行内意见').props.disabled,
        true,
        'stale 态行内意见提交必须锁定',
    );

    assert.ok(approveCard(), '已展开的审批面板不得在 stale 轮询中关闭');
    assert.equal(approveCheckboxes()[0].props.checked, true, '人工判断勾选不得清空');
    assert.equal(approveCheckboxes()[0].props.disabled, true, 'stale 态人工判断勾选应锁定');
    assert.equal(approveWaives()[1].props.value, '已线下核验可跳过', '放弃理由不得清空');
    assert.equal(approveWaives()[1].props.disabled, true, 'stale 态放弃理由应锁定');
    assert.equal(
        harness.findButton('确认批准并提交').props.disabled,
        true,
        'stale 态批准提交必须锁定',
    );
    assert.equal(
        harness.findButton('仅提交意见').props.disabled,
        true,
        'stale 态仅提交意见必须锁定',
    );

    // 再次 7s 轮询（版本继续推进到 3），草稿仍保持不丢失
    currentDetail = makeCandidateDetail({
        id: '2026-11/issue-a',
        recordRevision: 3,
        updatedAt: '2026-12-01T03:00:00Z',
    });
    await harness.runActiveIntervals(7000);
    assert.equal(generalBox().props.value, '草稿二：未入队总体意见');
    assert.equal(inlineBox().props.value, '行内评论草稿内容');
    assert.equal(approveCheckboxes()[0].props.checked, true);

    // 5. 显式点击「重新加载并重绑」后：重置草稿、解除锁定并绑定最新 revision 3
    reloadBtn.props.onClick();
    await harness.flush();
    assert.doesNotMatch(harness.text(), /该问题已在其他窗口更新/);
    assert.equal(generalBox().props.value, '', '显式 rebind 后应重置总体意见草稿');
    assert.equal(generalBox().props.disabled, false, '显式 rebind 后应解除锁定');
    assert.equal(inlineBox(), undefined, '显式 rebind 后应关闭并重置行内草稿');
    assert.equal(approveCard(), undefined, '显式 rebind 后应重置展开面板');
    assert.match(harness.text(), /记录 3/);

    // 6. 写成功后重置草稿
    generalBox().props.onChange({ target: { value: '正式提交的意见' } });
    await harness.flush();
    harness.findButton('仅提交意见').props.onClick();
    await harness.flush();
    assert.equal(generalBox().props.value, '', '写成功后应重置总体意见');
    assert.match(harness.text(), /记录 4/);

    // 7. 切换 candidate.id 后重置草稿
    generalBox().props.onChange({ target: { value: '切换前草稿' } });
    await harness.flush();
    harness.findButton('← 队列').props.onClick();
    await harness.flush();
    const otherCard = harness
        .allNodes()
        .find((n) => n.props?.className === 'dcr-item' && textOf(n).includes('另一个问题'));
    assert.ok(otherCard);
    otherCard.props.onClick();
    await harness.flush();
    assert.equal(generalBox().props.value, '', '切换 candidate.id 后应重置草稿');
});

test('P1-16 unit: composeAuditNote merges extra requirements cleanly into contract note', () => {
    const { composeAuditNote } = auditFlowMod;
    assert.equal(composeAuditNote('', ''), '');
    assert.equal(composeAuditNote('  仅关注并发安全  ', '   \n  '), '仅关注并发安全');
    assert.equal(
        composeAuditNote('', ' 保留公开 API \r\n\n 不改持久化格式 '),
        '额外要求：\n- 保留公开 API\n- 不改持久化格式',
    );
    assert.equal(
        composeAuditNote('关注重试链路', '保留公开 API\n禁止引入新依赖'),
        '关注重试链路\n\n额外要求：\n- 保留公开 API\n- 禁止引入新依赖',
    );
});

test('P1-16 UI: audit form merges extra requirements into note and never sends extraRequirements or focus', async (t) => {
    const harness = createLocalAppHarness(async ({ method, url }) => {
        if (url.pathname.endsWith('/connection')) {
            return {
                body: {
                    controlToken: 'tok',
                    configured: false,
                    enabled: false,
                    mode: 'local',
                    centerUrl: '',
                    centralId: '',
                    nodeId: '',
                    reviewIdentity: '',
                    phase: 'stopped',
                    nodeOnline: false,
                    generation: 1,
                    candidates: [],
                    projects: [],
                    logs: [],
                    hasCredentials: false,
                    localAvailable: true,
                    legacy: false,
                },
            };
        }
        if (url.pathname.endsWith('/health')) {
            return {
                body: {
                    app: 'dsh-code-review',
                    version: '0.3.0',
                    configured: true,
                    repoRoot: 'F:/repo',
                    owner: 'alice',
                    vcsType: 'git',
                    currentBase: 'abc1234567890',
                    diagnostics: [],
                    counts: {},
                },
            };
        }
        if (url.pathname.endsWith('/settings')) {
            return {
                body: {
                    configured: true,
                    settings: {
                        repoRoot: 'F:/repo',
                        owner: 'alice',
                        vcsType: 'git',
                        baseBranch: 'main',
                        runner: 'dsh',
                        dshCommand: '',
                        externalCommand: '',
                        autoFixOnFailure: true,
                        gateTimeoutMs: 600000,
                        syncBeforeApprove: true,
                        stageExecutors: [],
                    },
                    validation: { ok: true, errors: [], vcsType: 'git' },
                    suggestedOwner: 'alice',
                    runners: [],
                },
            };
        }
        if (url.pathname.endsWith('/queue')) {
            return {
                body: {
                    configured: true,
                    items: [],
                    errors: [],
                    currentBase: 'abc1234567890',
                    counts: {},
                    owner: 'alice',
                    me: 'alice',
                },
            };
        }
        if (url.pathname.endsWith('/findings')) return { body: { findings: [], errors: [] } };
        if (url.pathname.endsWith('/audit/prompt')) {
            return { body: { prompt: `PROMPT:${url.searchParams.get('note')}` } };
        }
        if (method === 'POST' && url.pathname.endsWith('/audit/manual')) {
            return {
                body: {
                    auditId: 'audit-manual-1',
                    prompt: 'MANUAL_PROMPT',
                    job: {
                        id: 'job-m',
                        type: 'audit',
                        status: 'succeeded',
                        startedAt: '',
                        log: [],
                    },
                },
            };
        }
        if (method === 'POST' && url.pathname.endsWith('/audit/session')) {
            return {
                body: {
                    sessionId: 'sess-1',
                    auditId: 'audit-session-1',
                    job: {
                        id: 'job-s',
                        type: 'audit',
                        status: 'succeeded',
                        startedAt: '',
                        log: [],
                    },
                },
            };
        }
        return { body: {} };
    });
    t.after(() => harness.dispose());

    await harness.flush();
    harness.findButton('本地评审').props.onClick();
    await harness.flush();

    harness.findButton('审查仓库').props.onClick();
    await harness.flush();

    const targetInput = harness
        .allNodes()
        .find((n) => n.type === 'input' && n.props?.placeholder === '例如 src/ 或 packages/core/');
    const noteInput = harness
        .allNodes()
        .find(
            (n) =>
                n.type === 'textarea' &&
                n.props?.placeholder === '例如：覆盖写入成功后响应超时的重试链路。',
        );
    const extraInput = harness
        .allNodes()
        .find(
            (n) =>
                n.type === 'textarea' && n.props?.placeholder === '每行一条，例如：保留公开 API。',
        );
    assert.ok(targetInput && noteInput && extraInput, '审查表单输入项应全部渲染');

    targetInput.props.onChange({ target: { value: 'src/auth/' } });
    noteInput.props.onChange({ target: { value: '重点核查并发锁' } });
    extraInput.props.onChange({ target: { value: '保留公开 API\n禁止引入新依赖' } });
    await harness.flush();

    const expectedNote = '重点核查并发锁\n\n额外要求：\n- 保留公开 API\n- 禁止引入新依赖';

    // 1. GET /audit/prompt
    harness.findButton('仅预览提示词').props.onClick();
    await harness.flush();
    const promptReq = harness.requests.find((r) => r.pathname.endsWith('/audit/prompt'));
    assert.ok(promptReq, '应发出 /audit/prompt 请求');
    assert.equal(promptReq.searchParams.targetPath, 'src/auth/');
    assert.equal(promptReq.searchParams.mode, 'session');
    assert.equal(promptReq.searchParams.note, expectedNote);
    assert.equal('extraRequirements' in promptReq.searchParams, false);
    assert.equal('focus' in promptReq.searchParams, false);

    // 2. POST /audit/manual
    harness.findButton('创建外部执行租约').props.onClick();
    await harness.flush();
    const manualReq = harness.requests.find((r) => r.pathname.endsWith('/audit/manual'));
    assert.ok(manualReq, '应发出 /audit/manual 请求');
    assert.deepEqual(manualReq.body, { targetPath: 'src/auth/', note: expectedNote });
    assert.equal('extraRequirements' in manualReq.body, false);
    assert.equal('focus' in manualReq.body, false);

    // 3. POST /audit/session
    harness.findButton('启动审查会话').props.onClick();
    await harness.flush();
    const sessionReq = harness.requests.find((r) => r.pathname.endsWith('/audit/session'));
    assert.ok(sessionReq, '应发出 /audit/session 请求');
    assert.deepEqual(sessionReq.body, { targetPath: 'src/auth/', note: expectedNote });
    assert.equal('extraRequirements' in sessionReq.body, false);
    assert.equal('focus' in sessionReq.body, false);
});

test('P1-18 (AC-RECOVERY-01) UI: recoveryBlocker banner renders, blocks writes, enforces check, handles dirty 409, and clears via POST /recovery/clear', async (t) => {
    let blocker = {
        repoRoot: 'F:/repo',
        state: 'recovery_required',
        kind: 'approve',
        reason: 'COMMIT_OUTCOME_UNKNOWN',
        detail: 'SVN 提交结果不明，请人工核对版本历史与工作副本',
        candidateId: '2026-11/sample-issue',
        jobId: 'job-recover-42',
        updatedAt: '2026-12-01T01:30:00Z',
    };
    let clearAttempt = 0;

    const harness = createLocalAppHarness(async ({ method, url }) => {
        if (url.pathname.endsWith('/connection')) {
            return {
                body: {
                    controlToken: 'tok',
                    configured: false,
                    enabled: false,
                    mode: 'local',
                    centerUrl: '',
                    centralId: '',
                    nodeId: '',
                    reviewIdentity: '',
                    phase: 'stopped',
                    nodeOnline: false,
                    generation: 1,
                    candidates: [],
                    projects: [],
                    logs: [],
                    hasCredentials: false,
                    localAvailable: true,
                    legacy: false,
                },
            };
        }
        if (url.pathname.endsWith('/health')) {
            return {
                body: {
                    app: 'dsh-code-review',
                    version: '0.3.0',
                    configured: true,
                    repoRoot: 'F:/repo',
                    owner: 'alice',
                    vcsType: 'svn',
                    currentBase: '1234',
                    diagnostics: [
                        '缺少 .ai-review/reviewers.yml',
                        ...(blocker
                            ? [`仓库待恢复阻塞（${blocker.reason}）：${blocker.detail}`]
                            : []),
                    ],
                    counts: { pending: 1 },
                    ...(blocker ? { recoveryBlocker: blocker } : {}),
                },
            };
        }
        if (url.pathname.endsWith('/settings')) {
            return {
                body: {
                    configured: true,
                    settings: {
                        repoRoot: 'F:/repo',
                        owner: 'alice',
                        vcsType: 'svn',
                        baseBranch: '',
                        runner: 'dsh',
                        dshCommand: '',
                        externalCommand: '',
                        autoFixOnFailure: true,
                        gateTimeoutMs: 600000,
                        syncBeforeApprove: true,
                        stageExecutors: [],
                    },
                    validation: { ok: true, errors: [], vcsType: 'svn' },
                    suggestedOwner: 'alice',
                    runners: [],
                },
            };
        }
        if (url.pathname.endsWith('/queue')) {
            return {
                body: {
                    configured: true,
                    items: [],
                    errors: [],
                    currentBase: '1234',
                    counts: { pending: 1 },
                    owner: 'alice',
                    me: 'alice',
                },
            };
        }
        if (url.pathname.endsWith('/findings')) return { body: { findings: [], errors: [] } };
        if (method === 'POST' && url.pathname.endsWith('/recovery/clear')) {
            clearAttempt++;
            if (clearAttempt === 1) {
                return {
                    status: 409,
                    body: {
                        error: {
                            code: 'conflict',
                            message: '无法解除恢复阻塞：业务工作区仍不干净（src/foo.ts）',
                        },
                    },
                };
            }
            blocker = undefined;
            return { status: 200, body: { cleared: true } };
        }
        return { body: {} };
    });
    t.after(() => harness.dispose());

    await harness.flush();
    harness.findButton('本地评审').props.onClick();
    await harness.flush();

    // 1. 顶栏与恢复横幅显著展示阻塞详情
    assert.match(harness.text(), /待恢复阻塞/);
    const alertBar = () => harness.allNodes().find((n) => n.props?.className === 'dcr-recovery');
    assert.ok(alertBar(), '顶栏下方应展示恢复阻塞横幅');
    const alertText = textOf(alertBar());
    assert.match(alertText, /RECOVERY_REQUIRED/);
    assert.match(alertText, /COMMIT_OUTCOME_UNKNOWN/);
    assert.match(alertText, /SVN 提交结果不明/);
    assert.match(alertText, /2026-11\/sample-issue/);

    // 队列写入口在恢复阻塞态被禁用
    assert.equal(
        harness.findButton('一键初始化 reviewers.yml').props.disabled,
        true,
        '恢复阻塞态下应禁用 reviewers 初始化按钮',
    );
    harness.findButton('审查仓库').props.onClick();
    await harness.flush();
    assert.equal(
        harness.findButton('启动审查会话').props.disabled,
        true,
        '恢复阻塞态下应禁用启动审查会话按钮',
    );
    assert.equal(
        harness.findButton('仅预览提示词').props.disabled,
        false,
        '只读提示词预览仍应可用',
    );

    // 2. 未勾选人工核验前，“解除恢复阻塞”按钮禁用
    const clearBtn = () => harness.findButton('解除恢复阻塞');
    assert.ok(clearBtn(), '应渲染解除恢复阻塞按钮');
    assert.equal(clearBtn().props.disabled, true, '未勾选人工核验前禁止点击解除恢复阻塞');

    const checkbox = () =>
        collectNodes(alertBar()).find((n) => n.type === 'input' && n.props?.type === 'checkbox');
    const reasonInput = () =>
        collectNodes(alertBar()).find(
            (n) => n.type === 'input' && n.props?.placeholder === '排查备注（选填）',
        );
    checkbox().props.onChange({ target: { checked: true } });
    reasonInput().props.onChange({ target: { value: '已核对提交与工作副本' } });
    await harness.flush();
    assert.equal(clearBtn().props.disabled, false, '勾选人工核验后应解锁按钮');

    // 3. 首次点击命中 409（工作区仍脏）：展示精确错误且保留阻塞横幅
    clearBtn().props.onClick();
    await harness.flush();
    const clearReqs1 = harness.requests.filter((r) => r.pathname.endsWith('/recovery/clear'));
    assert.equal(clearReqs1.length, 1);
    assert.deepEqual(clearReqs1[0].body, {
        confirmWorkspaceChecked: true,
        reason: '已核对提交与工作副本',
    });
    assert.ok(alertBar(), '解除失败后应继续保留恢复阻塞横幅');
    assert.match(textOf(alertBar()), /业务工作区仍不干净（src\/foo\.ts）/);

    // 4. 清理工作区后再次点击：200 成功解除，刷新 /health 与 /queue，横幅消失且写按钮解锁
    const healthCountBefore = harness.requests.filter((r) => r.pathname.endsWith('/health')).length;
    const queueCountBefore = harness.requests.filter((r) => r.pathname.endsWith('/queue')).length;
    clearBtn().props.onClick();
    await harness.flush();

    const clearReqs2 = harness.requests.filter((r) => r.pathname.endsWith('/recovery/clear'));
    assert.equal(clearReqs2.length, 2);
    assert.equal(clearReqs2[1].body.confirmWorkspaceChecked, true);
    assert.ok(
        harness.requests.filter((r) => r.pathname.endsWith('/health')).length > healthCountBefore,
        '解除成功后必须刷新 /health',
    );
    assert.ok(
        harness.requests.filter((r) => r.pathname.endsWith('/queue')).length > queueCountBefore,
        '解除成功后必须刷新 /queue',
    );
    assert.equal(alertBar(), undefined, '解除成功后恢复阻塞横幅应消失');
    assert.doesNotMatch(harness.text(), /待恢复阻塞/);
    assert.equal(
        harness.findButton('一键初始化 reviewers.yml').props.disabled,
        false,
        '解除成功后写入口应恢复可用',
    );
    assert.equal(
        harness.findButton('启动审查会话').props.disabled,
        false,
        '解除成功后启动审查会话应恢复可用',
    );
});

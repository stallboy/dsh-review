import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as jsx from 'react/jsx-runtime';
import ts from 'typescript';
import * as protocol from '../packages/protocol/dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = path.join(root, 'packages/dsh-plugin/src/client');

/** 透明加载 packages/dsh-plugin/src/client/*.ts（CommonJS + 共享上下文），无需依赖预编译 IIFE 产物。 */
function loadClientSuite(globals = {}) {
    const cache = new Map();
    const ctx = vm.createContext({
        URL,
        URLSearchParams,
        AbortController,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        console,
        structuredClone,
        document: { baseURI: 'http://127.0.0.1:13889/' },
        window: { addEventListener() {}, removeEventListener() {} },
        navigator: { clipboard: { writeText: async () => undefined } },
        ...globals,
    });

    function loadModule(moduleName) {
        const clean = moduleName.replace(/^\.\//, '').replace(/\.js$/, '');
        if (cache.has(clean)) return cache.get(clean);
        const filePath = path.join(clientDir, `${clean}.ts`);
        const source = readFileSync(filePath, 'utf8');
        const js = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
            },
        }).outputText;
        const mod = { exports: {} };
        cache.set(clean, mod.exports);
        const fn = vm.runInContext(`(function(exports, require, module) {\n${js}\n})`, ctx, {
            filename: filePath,
        });
        fn(
            mod.exports,
            (spec) => {
                if (spec === '@dsh-review/protocol') return protocol;
                if (spec.startsWith('./')) return loadModule(spec);
                throw new Error(`Unexpected import in client module: ${spec}`);
            },
            mod,
        );
        cache.set(clean, mod.exports);
        return mod.exports;
    }

    return { loadModule };
}

function createMiniReact() {
    let current = null;
    let dirty = false;
    const components = new Map();
    const effects = [];

    const sameDeps = (a, b) =>
        a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

    const React = {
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
            const [ref] = React.useState(() => ({ current: initial }));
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
            return React.useMemo(() => fn, deps);
        },
        useEffect(effect, deps) {
            const owner = current;
            const idx = owner.index++;
            if (!deps || !sameDeps(owner.hooks[idx]?.deps, deps)) {
                effects.push(() => {
                    owner.hooks[idx]?.cleanup?.();
                    owner.hooks[idx] = { deps, cleanup: effect() };
                });
            }
        },
        useLayoutEffect(effect, deps) {
            React.useEffect(effect, deps);
        },
        useReducer(reducer, initial) {
            const [value, setValue] = React.useState(initial);
            return [value, (action) => setValue((prev) => reducer(prev, action))];
        },
        useContext(ctxObj) {
            return ctxObj._value;
        },
    };

    function renderNode(node, keyPath, seen) {
        if (node == null || typeof node === 'boolean') return node;
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) {
            return node.map((child, idx) => renderNode(child, `${keyPath}.${idx}`, seen));
        }
        if (typeof node === 'object' && typeof node.type === 'function') {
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
                rendered = node.type(node.props ?? {});
            } finally {
                current = prev;
            }
            return renderNode(rendered, compKey, seen);
        }
        if (typeof node === 'object') {
            const rawChildren =
                node.children !== undefined
                    ? node.children
                    : node.props?.children !== undefined
                      ? [node.props.children].flat(Infinity)
                      : [];
            return {
                type: node.type,
                props: node.props ?? {},
                children: rawChildren.map((child, idx) =>
                    renderNode(child, `${keyPath}/${idx}`, seen),
                ),
            };
        }
        return node;
    }

    function mount(renderRoot) {
        let tree = null;
        const commit = () => {
            for (let guard = 0; guard < 20; guard++) {
                dirty = false;
                const seen = new Set();
                tree = renderNode(renderRoot(), 'root', seen);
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
            return tree;
        };
        const unmount = () => {
            for (const inst of components.values()) {
                for (const h of inst.hooks) {
                    if (h && typeof h === 'object' && typeof h.cleanup === 'function') {
                        h.cleanup();
                    }
                }
            }
            components.clear();
        };
        return {
            commit,
            unmount,
            tree: () => tree,
        };
    }

    return { React, mount };
}

function textOf(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (typeof node === 'object') {
        if (node.children !== undefined) return textOf(node.children);
        if (node.props?.children !== undefined) return textOf(node.props.children);
    }
    return '';
}

function collectNodes(node, out = []) {
    if (node == null || typeof node === 'boolean') return out;
    if (Array.isArray(node)) {
        for (const item of node) collectNodes(item, out);
        return out;
    }
    if (typeof node === 'object') {
        out.push(node);
        if (node.children !== undefined) collectNodes(node.children, out);
        else if (node.props?.children !== undefined) collectNodes(node.props.children, out);
    }
    return out;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

function makeSettings(overrides = {}) {
    return {
        repoRoot: '/repo',
        owner: 'alice',
        vcsType: 'git',
        shadowGitRoot: '',
        baseBranch: 'master',
        runner: 'dsh',
        dshCommand: '',
        externalCommand: '',
        autoFixOnFailure: true,
        gateTimeoutMs: 600_000,
        syncBeforeApprove: true,
        stageExecutors: ['codex', 'claude'],
        ...overrides,
    };
}

function makeCandidateDetail(overrides = {}) {
    const id = overrides.id ?? '2026-11/sample-issue';
    const recordRevision = overrides.recordRevision ?? 1;
    const owner = overrides.owner ?? 'alice';
    const updatedAt = overrides.updatedAt ?? '2026-12-01T01:00:00Z';
    const status = overrides.status ?? 'pending';
    const humanDecisions = overrides.humanDecisions ?? [
        { id: 'd1', question: '确认向后兼容性', note: '重点检查旧版客户端请求体' },
    ];
    const patchText =
        overrides.patchText ??
        [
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
        currentPatch: 2,
        gateChecks: ['npm run typecheck'],
    };
    const patches = [
        {
            id: 1,
            optionId: 'opt-a',
            patch: '001.patch',
            baseRevision: 'abc1234567890',
            sha256: 'a'.repeat(64),
            author: 'ai',
            createdAt: '2026-12-01T00:00:00Z',
        },
        {
            id: 2,
            optionId: 'opt-a',
            patch: '002.patch',
            baseRevision: 'abc1234567890',
            sha256: 'b'.repeat(64),
            author: 'ai',
            createdAt: '2026-12-01T00:30:00Z',
        },
    ];
    const comments = overrides.comments ?? [];
    const finding =
        overrides.finding !== undefined
            ? overrides.finding
            : {
                  id,
                  findingId: `f-${id}`,
                  recordRevision,
                  owner,
                  updatedAt,
                  title: overrides.title ?? '示例审查问题',
                  summary: '摘要',
                  module: 'src',
                  auditType: 'bugfix',
                  priority: 'P1',
                  issueStatus: status,
                  issueKind: 'repair',
                  dependsOn: null,
                  deferred: false,
                  disposition: 'undecided',
                  baseRevision: 'abc1234567890',
                  targetFiles: ['src/foo.ts'],
                  repairPlan: '修复计划',
                  options: [
                      {
                          optionId: 'opt-a',
                          patchId: 2,
                          summary: '更新导出常量',
                          tradeoff: '无',
                          banned: false,
                      },
                  ],
                  repairHints: [],
                  repairAttempts: [],
              };
    return {
        selection: { optionId: 'opt-a', patchId: 2 },
        selectedOption: option,
        selectedPatch: patches[1],
        selectedPatchBanned: false,
        finding,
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
                module: 'src',
                priority: 'P1',
                tags: ['core'],
                status,
                ticket: null,
                recordRevision,
                targetFiles: ['src/foo.ts'],
                humanDecisions,
                patches,
                options: [option],
                repairAttempts: [],
                comments,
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
        comments,
        validation: [],
        revisionStats: {},
        canAct: overrides.canAct ?? true,
        me: 'alice',
    };
}

function makeQueueSummary(overrides = {}) {
    return {
        id: '2026-11/sample-issue',
        findingId: 'f-sample',
        title: '示例问题',
        module: 'src',
        auditType: 'bugfix',
        issueKind: 'repair',
        dependsOn: null,
        priority: 'P1',
        owner: 'alice',
        status: 'pending',
        tags: ['security'],
        targetFiles: ['src/foo.ts'],
        ticket: 'T-100',
        currentRevision: 1,
        recordRevision: 1,
        createdAt: '2026-11-15T10:00:00.000Z',
        updatedAt: '2026-11-15T10:00:00.000Z',
        baseRevision: 'abc1234567890',
        patchStats: { files: 1, additions: 1, deletions: 1, entries: [] },
        unresolvedComments: 0,
        humanJudgmentCount: 1,
        humanJudgmentDeclared: true,
        isBaseBehind: false,
        lastFeedback: '',
        deferred: false,
        options: [],
        ...overrides,
    };
}

function makeFinding(overrides = {}) {
    return {
        id: '2026-11/sample-issue',
        findingId: 'f-sample',
        recordRevision: 1,
        owner: 'alice',
        updatedAt: '2026-11-15T10:00:00.000Z',
        title: '示例问题',
        summary: '说明',
        module: 'src',
        auditType: 'bugfix',
        priority: 'P1',
        issueStatus: 'pending',
        issueKind: 'repair',
        dependsOn: null,
        deferred: false,
        disposition: 'undecided',
        baseRevision: 'abc1234567890',
        targetFiles: ['src/foo.ts'],
        repairPlan: '修复计划',
        options: [],
        repairHints: [],
        repairAttempts: [],
        ...overrides,
    };
}

function createLocalAppFixture(fetchHandler) {
    const intervals = [];
    const requests = [];
    const fetch = async (rawUrl, init = {}) => {
        const url = new URL(String(rawUrl));
        const method = (init.method ?? 'GET').toUpperCase();
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        const pathOnly = url.pathname.replace(/^\/dsh-code-review\/api/, '');
        const entry = { method, path: pathOnly, search: url.search, url, body };
        requests.push(entry);
        const result = await fetchHandler(entry);
        const status = result?.status ?? 200;
        const payload = result?.body !== undefined ? result.body : result;
        return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
        };
    };

    const suite = loadClientSuite({
        fetch,
        setInterval: (fn, ms) => {
            const handle = { fn, ms, cleared: false };
            intervals.push(handle);
            return handle;
        },
        clearInterval: (handle) => {
            if (handle) handle.cleared = true;
        },
    });

    const { React, mount } = createMiniReact();
    const RichText = suite.loadModule('./rich-text.js').createRichText(React);
    const FindingCard = suite.loadModule('./finding-card.js').createFindingCard(React, RichText);
    const DiffView = suite.loadModule('./diff-view.js').createDiffView(React, RichText);
    const SettingsView = suite.loadModule('./settings-view.js').createSettingsView(React);
    const QueueView = suite.loadModule('./queue-view.js').createQueueView(React, FindingCard);
    const DetailView = suite
        .loadModule('./detail-view.js')
        .createDetailView(React, RichText, FindingCard, DiffView);
    const App = suite.loadModule('./app.js').createApp(React, SettingsView, QueueView, DetailView);

    const onRepoChange = () => {};
    const mounted = mount(() => React.createElement(App, { onRepoChange }));
    const settle = async (rounds = 8) => {
        for (let i = 0; i < rounds; i++) {
            mounted.commit();
            await flushMicrotasks(2);
            mounted.commit();
        }
    };

    return {
        mounted,
        settle,
        requests,
        intervals,
        nodes: () => collectNodes(mounted.tree()),
        text: () => textOf(mounted.tree()),
        button: (label) =>
            collectNodes(mounted.tree()).find(
                (n) => n.type === 'button' && textOf(n).includes(label),
            ),
        unmount: () => mounted.unmount(),
    };
}

function loadWebView(relPath, mocks) {
    const filePath = path.join(root, relPath);
    const source = readFileSync(filePath, 'utf8');
    const js = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true,
        },
    }).outputText;
    const mod = { exports: {} };
    const ctx = vm.createContext({
        exports: mod.exports,
        module: mod,
        URL,
        URLSearchParams,
        structuredClone,
        console,
        setInterval: mocks.setInterval ?? setInterval,
        clearInterval: mocks.clearInterval ?? clearInterval,
        sessionStorage: mocks.sessionStorage ?? {
            getItem: () => null,
            setItem() {},
            removeItem() {},
        },
        window: mocks.window ?? { confirm: () => true },
        require: (spec) => {
            if (spec === 'react') return mocks.React;
            if (spec === 'react/jsx-runtime') return jsx;
            if (spec === '@dsh-review/protocol') return protocol;
            if (spec in mocks.modules) return mocks.modules[spec];
            throw new Error(`Unexpected web module import: ${spec}`);
        },
    });
    vm.runInContext(js, ctx, { filename: filePath });
    return mod.exports;
}

// ============================================================================
// P2-19A：rebind 推进代数丢弃在途旧轮询 + runWrite 优先 loadDetail，不触发假过期锁
// ============================================================================

test('P2-19A：detailReducer 丢弃旧 bindingVersion 的迟到 loaded 响应', () => {
    const { detailReducer, EMPTY_DETAIL_STATE } = loadClientSuite().loadModule('./types.js');
    const v1 = makeCandidateDetail({ recordRevision: 1, updatedAt: '2026-12-01T01:00:00Z' });
    const v2 = makeCandidateDetail({ recordRevision: 2, updatedAt: '2026-12-01T02:00:00Z' });

    let state = detailReducer(EMPTY_DETAIL_STATE, { type: 'open', id: v1.candidate.id });
    assert.equal(state.bindingVersion, 1);
    state = detailReducer(state, { type: 'loaded', detail: v1, bindingVersion: 1 });
    assert.equal(state.stale, false);
    assert.equal(state.guard?.revision, 1);

    // 写操作成功后 rebind（bindingVersion=2），在途旧轮询（bindingVersion=1）迟到必须被丢弃
    state = detailReducer(state, { type: 'rebind' });
    assert.equal(state.bindingVersion, 2);
    assert.equal(state.guard, null);
    state = detailReducer(state, { type: 'loaded', detail: v1, bindingVersion: 1 });
    assert.equal(state.guard, null, '迟到旧轮询不得抢先绑定旧版 guard');

    // 新版本详情到达后正常重绑且不触发假 stale
    state = detailReducer(state, { type: 'loaded', detail: v2, bindingVersion: 2 });
    assert.equal(state.stale, false);
    assert.equal(state.guard?.revision, 2);
    assert.equal(state.detail?.candidate.meta.recordRevision, 2);
});

test('P2-19A：runWrite 先 loadDetail 再 loadQueue 且丢弃在途 7s 旧轮询，不触发假过期锁', async () => {
    const v1 = makeCandidateDetail({ recordRevision: 1, updatedAt: '2026-12-01T01:00:00Z' });
    const v2 = makeCandidateDetail({ recordRevision: 2, updatedAt: '2026-12-01T02:00:00Z' });
    let candidateCalls = 0;
    const slowPoll = deferred();
    const postWriteDetail = deferred();
    const postWriteOrder = [];
    let afterDecisionWrite = false;

    const app = createLocalAppFixture(async (req) => {
        if (req.path === '/health') {
            return {
                app: 'dsh-code-review',
                version: '1.0.0',
                configured: true,
                repoRoot: '/repo',
                owner: 'alice',
                vcsType: 'git',
                currentBase: 'abc1234567890',
                diagnostics: [],
                counts: { pending: 1 },
            };
        }
        if (req.path === '/settings') {
            return {
                configured: true,
                settings: makeSettings(),
                validation: { ok: true, errors: [], vcsType: 'git' },
                suggestedOwner: 'alice',
                runners: [],
            };
        }
        if (req.path === '/queue') {
            if (afterDecisionWrite) postWriteOrder.push('queue');
            return {
                configured: true,
                items: [makeQueueSummary()],
                errors: [],
                currentBase: 'abc1234567890',
                counts: { pending: 1 },
                owner: 'alice',
                me: 'alice',
            };
        }
        if (req.path === '/findings') return { findings: [makeFinding()], errors: [] };
        if (req.path === '/diff') {
            return {
                mode: 'full',
                unifiedDiff: v1.patchText,
                fromRevision: null,
                toRevision: 2,
                fromBase: null,
                toBase: 'abc1234567890',
                resolutionMode: null,
                notes: [],
            };
        }
        if (req.path === '/candidate') {
            candidateCalls += 1;
            if (afterDecisionWrite) postWriteOrder.push('candidate');
            if (candidateCalls === 1) return v1;
            if (candidateCalls === 2) return slowPoll.promise;
            if (candidateCalls === 3) return postWriteDetail.promise;
            return v2;
        }
        if (req.path === '/finding/decision') {
            afterDecisionWrite = true;
            return { ok: true };
        }
        return {};
    });

    await app.settle();
    // 打开详情页
    const queueItem = app.nodes().find((n) => n.props?.className === 'dcr-item');
    assert.ok(queueItem, '应渲染队列项');
    queueItem.props.onClick();
    await app.settle();
    assert.equal(candidateCalls, 1);

    // 触发 7s 轮询（在途慢请求）
    const detailPoll = app.intervals.find((item) => !item.cleared && item.ms === 7000);
    assert.ok(detailPoll, '应存在 7s 详情轮询定时器');
    detailPoll.fn();
    await flushMicrotasks(2);
    assert.equal(candidateCalls, 2);

    // 触发 FindingCard 写操作（走 runWrite）
    const takeoverBtn = app.button('人工接手');
    assert.ok(takeoverBtn, '详情页 FindingCard 应渲染人工接手按钮');
    takeoverBtn.props.onClick();
    await flushMicrotasks(4);
    assert.equal(candidateCalls, 3, 'runWrite 应在 rebind 后优先发起 loadDetail');

    // 让在途旧 7s 轮询在 rebind 之后、新版 loadDetail 返回之前先回包旧版本 v1
    slowPoll.resolve(v1);
    await app.settle();
    postWriteDetail.resolve(v2);
    await app.settle();

    assert.deepEqual(postWriteOrder.slice(0, 2), ['candidate', 'queue']);
    assert.doesNotMatch(app.text(), /当前页面已锁定提交|重新加载并重绑/);
    assert.match(app.text(), /记录 2/);
    app.unmount();
});

// ============================================================================
// P2-19B：loadQueue 与 loadDiff 请求序号保护，丢弃乱序迟到响应
// ============================================================================

test('P2-19B：loadQueue 与 loadDiff 丢弃乱序迟到响应，不覆盖最新筛选或最新差异', async () => {
    const v1 = makeCandidateDetail();
    const slowQueue = deferred();
    const slowIncrementalDiff = deferred();
    let queueCalls = 0;

    const app = createLocalAppFixture(async (req) => {
        if (req.path === '/health') {
            return {
                app: 'dsh-code-review',
                version: '1.0.0',
                configured: true,
                repoRoot: '/repo',
                owner: 'alice',
                vcsType: 'git',
                currentBase: 'abc1234567890',
                diagnostics: [],
                counts: { pending: 2 },
            };
        }
        if (req.path === '/settings') {
            return {
                configured: true,
                settings: makeSettings(),
                validation: { ok: true, errors: [], vcsType: 'git' },
                suggestedOwner: 'alice',
                runners: [],
            };
        }
        if (req.path === '/queue') {
            queueCalls += 1;
            if (req.url.searchParams.get('text') === 'slow') return slowQueue.promise;
            const title = req.url.searchParams.get('text') === 'fast' ? '最新快速结果' : '初始问题';
            return {
                configured: true,
                items: [makeQueueSummary({ id: '2026-11/item', title })],
                errors: [],
                currentBase: 'abc1234567890',
                counts: { pending: 1 },
                owner: 'alice',
                me: 'alice',
            };
        }
        if (req.path === '/findings') return { findings: [], errors: [] };
        if (req.path === '/candidate') return v1;
        if (req.path === '/diff') {
            if (req.url.searchParams.get('from') === '1') return slowIncrementalDiff.promise;
            return {
                mode: 'full',
                unifiedDiff: [
                    'diff --git a/src/full.ts b/src/full.ts',
                    '--- a/src/full.ts',
                    '+++ b/src/full.ts',
                    '@@ -1 +1 @@',
                    '-const fullOld = 1;',
                    '+const fullNew = 2;',
                ].join('\n'),
                fromRevision: null,
                toRevision: 2,
                fromBase: null,
                toBase: 'abc1234567890',
                resolutionMode: null,
                notes: [],
            };
        }
        return {};
    });

    await app.settle();
    const searchInput = app
        .nodes()
        .find((n) => n.type === 'input' && n.props?.placeholder === '搜索标题 / ticket / 目录');
    assert.ok(searchInput);

    // 连续键入 slow -> fast，让 fast 先回包、slow 迟到
    searchInput.props.onChange({ target: { value: 'slow' } });
    app.mounted.commit();
    await flushMicrotasks(2);
    const searchInput2 = app
        .nodes()
        .find((n) => n.type === 'input' && n.props?.placeholder === '搜索标题 / ticket / 目录');
    searchInput2.props.onChange({ target: { value: 'fast' } });
    await app.settle();
    assert.match(app.text(), /最新快速结果/);
    assert.ok(queueCalls >= 3);

    slowQueue.resolve({
        configured: true,
        items: [makeQueueSummary({ id: '2026-11/stale', title: '迟到旧筛选结果' })],
        errors: [],
        currentBase: 'abc1234567890',
        counts: { pending: 1 },
        owner: 'alice',
        me: 'alice',
    });
    await app.settle();
    assert.match(app.text(), /最新快速结果/);
    assert.doesNotMatch(app.text(), /迟到旧筛选结果/);

    // 进入详情页测试 loadDiff 乱序：切增量（慢）再切回完整差异（快），增量迟到不得覆盖完整差异
    const queueItem = app.nodes().find((n) => n.props?.className === 'dcr-item');
    queueItem.props.onClick();
    await app.settle();
    assert.match(app.text(), /fullNew/);

    app.button('版本增量').props.onClick();
    app.mounted.commit();
    await flushMicrotasks(2);
    app.button('完整差异').props.onClick();
    await app.settle();
    assert.match(app.text(), /fullNew/);

    slowIncrementalDiff.resolve({
        mode: 'incremental',
        unifiedDiff: [
            'diff --git a/src/late.ts b/src/late.ts',
            '--- a/src/late.ts',
            '+++ b/src/late.ts',
            '@@ -1 +1 @@',
            '-const lateOld = 1;',
            '+const lateIncremental = 999;',
        ].join('\n'),
        fromRevision: 1,
        toRevision: 2,
        fromBase: 'abc1234567890',
        toBase: 'abc1234567890',
        resolutionMode: null,
        notes: [],
    });
    await app.settle();
    assert.match(app.text(), /fullNew/);
    assert.doesNotMatch(app.text(), /lateIncremental/);
    app.unmount();
});

// ============================================================================
// P2-15A / P2-15B / P2-15C：双端日志轮询互斥 + 本地终态 Job 解锁与刷新
// ============================================================================

test('P2-15A/B/C：useJobPolling 在途互斥防日志重复，且 cancelJob/startJob 遇终态立即解锁并刷新', async () => {
    const intervals = [];
    const suite = loadClientSuite({
        setInterval: (fn, ms) => {
            const handle = { fn, ms, cleared: false };
            intervals.push(handle);
            return handle;
        },
        clearInterval: (handle) => {
            if (handle) handle.cleared = true;
        },
    });
    const { useJobPolling } = suite.loadModule('./use-job-polling.js');
    const { React, mount } = createMiniReact();

    const firstPoll = deferred();
    const getPaths = [];
    let cancelResponse = null;
    let startResponse = null;
    const calls = { busy: [], rebind: 0, detail: 0, diff: 0, queue: 0, health: 0 };

    const api = {
        get: async (p) => {
            getPaths.push(p);
            if (getPaths.length === 1) return firstPoll.promise;
            return {
                id: 'job-1',
                type: 'approve',
                status: 'running',
                startedAt: '2026-12-01T00:00:00Z',
                log: ['line-2'],
                logOffset: 2,
            };
        },
        post: async (p) => {
            if (p.endsWith('/cancel')) return { job: cancelResponse };
            return { jobId: startResponse.id, job: startResponse };
        },
        put: async () => ({}),
        clearRecovery: async () => ({ cleared: true }),
        dispose() {},
    };

    let hookState = null;
    const Harness = () => {
        hookState = useJobPolling(React, {
            api,
            detail: makeCandidateDetail(),
            setBusy: (b) => calls.busy.push(b),
            setError: () => {},
            context: {
                selectedId: '2026-11/sample-issue',
                selectedIssue: null,
                diffMode: 'full',
                diffFrom: 1,
                setSelectedIssue: () => {},
                onRebindDetail: () => {
                    calls.rebind += 1;
                },
                loadDetail: async () => {
                    calls.detail += 1;
                },
                loadDiff: async () => {
                    calls.diff += 1;
                },
                loadQueue: async () => {
                    calls.queue += 1;
                },
                refreshHealth: async () => {
                    calls.health += 1;
                },
            },
        });
        return null;
    };

    const mounted = mount(() => React.createElement(Harness, {}));
    mounted.commit();

    // P2-15A：慢轮询期间再次触发定时器不得并发发第二个同 since 请求
    startResponse = {
        id: 'job-1',
        type: 'approve',
        status: 'running',
        startedAt: '2026-12-01T00:00:00Z',
        log: [],
    };
    await hookState.startJob('/approve', { id: '2026-11/sample-issue' });
    mounted.commit();
    const activeTimer = intervals.find((item) => !item.cleared);
    assert.ok(activeTimer);

    activeTimer.fn();
    activeTimer.fn(); // 在途互斥应跳过此次并发请求
    await flushMicrotasks(2);
    assert.equal(getPaths.length, 1);

    firstPoll.resolve({
        id: 'job-1',
        type: 'approve',
        status: 'running',
        startedAt: '2026-12-01T00:00:00Z',
        log: ['line-1'],
        logOffset: 1,
    });
    await flushMicrotasks(4);
    mounted.commit();

    activeTimer.fn();
    await flushMicrotasks(4);
    mounted.commit();
    assert.deepEqual(getPaths, ['/jobs/job-1', '/jobs/job-1?since=1']);
    assert.deepEqual([...hookState.job.log], ['line-1', 'line-2']);

    // P2-15C：cancelJob 收到终态 Job 时立即 setBusy(false) 并刷新详情/差异/队列/健康
    cancelResponse = {
        id: 'job-1',
        type: 'approve',
        status: 'failed',
        startedAt: '2026-12-01T00:00:00Z',
        finishedAt: '2026-12-01T00:01:00Z',
        log: ['line-1', 'line-2', 'cancelled'],
    };
    hookState.cancelJob();
    await flushMicrotasks(6);
    mounted.commit();
    assert.equal(calls.busy.at(-1), false);
    assert.equal(calls.rebind, 1);
    assert.equal(calls.detail, 1);
    assert.equal(calls.diff, 1);
    assert.equal(calls.queue, 1);
    assert.equal(calls.health, 1);

    // P2-15B：startJob 防御性对齐——若直接返回终态 Job，也立即解锁并刷新
    startResponse = {
        id: 'job-2',
        type: 'rebase',
        status: 'succeeded',
        startedAt: '2026-12-01T00:02:00Z',
        finishedAt: '2026-12-01T00:02:01Z',
        log: ['done'],
    };
    await hookState.startJob('/rebase', { id: '2026-11/sample-issue' });
    await flushMicrotasks(4);
    mounted.commit();
    assert.equal(calls.busy.at(-1), false);
    assert.equal(calls.detail, 2);
    assert.equal(calls.queue, 2);
    mounted.unmount();
});

test('P2-15A：中央 Web Tasks.tsx 增量日志轮询具备在途互斥锁，慢响应不重复追加日志', async () => {
    const { React, mount } = createMiniReact();
    const intervals = [];
    const logRequests = [];
    const firstLog = deferred();

    const { Tasks } = loadWebView('apps/web/src/views/Tasks.tsx', {
        React,
        setInterval: (fn, ms) => {
            const handle = { fn, ms, cleared: false };
            intervals.push(handle);
            return handle;
        },
        clearInterval: (handle) => {
            if (handle) handle.cleared = true;
        },
        modules: {
            'react-router-dom': {
                Link: ({ children }) => children,
                useLocation: () => ({ search: '' }),
            },
            '@tanstack/react-query': {
                useQueryClient: () => ({ invalidateQueries: async () => undefined }),
                useMutation: () => ({ isPending: false, mutate: () => {} }),
                useQuery: ({ queryKey }) => {
                    if (queryKey[0] === 'tasks' && queryKey.length === 2) {
                        return {
                            isSuccess: true,
                            data: {
                                tasks: [
                                    {
                                        commandId: 'cmd-1',
                                        projectId: 'proj-1',
                                        operation: 'approve',
                                        state: 'executing',
                                        createdAt: '2026-12-01T00:00:00Z',
                                        actor: { reviewIdentity: 'alice' },
                                    },
                                ],
                            },
                        };
                    }
                    return { isSuccess: true, data: undefined };
                },
            },
            '../api.js': {
                command: async () => ({}),
                request: async (url) => {
                    logRequests.push(url);
                    if (logRequests.length === 1) return firstLog.promise;
                    return {
                        log: ['second-line'],
                        logOffset: 2,
                        totalLogLines: 2,
                        earliestLogOffset: 0,
                        logResetRequired: false,
                    };
                },
            },
            '../App.module.css': { default: {} },
            '../components/Common.js': {
                Badge: () => null,
                Empty: ({ children }) => children,
                ErrorBox: () => null,
                Heading: ({ children }) => children,
                Panel: ({ children }) => children,
                time: (v) => v,
            },
        },
    });

    const mounted = mount(() => React.createElement(Tasks, {}));
    mounted.commit();
    await flushMicrotasks(2);

    // 首次拉取在途，触发 2s 轮询应被互斥拦截
    const pollTimer = intervals.find((item) => !item.cleared && item.ms === 2000);
    assert.ok(pollTimer);
    pollTimer.fn();
    await flushMicrotasks(2);
    assert.deepEqual(logRequests, ['/tasks/cmd-1/logs']);

    firstLog.resolve({
        log: ['first-line'],
        logOffset: 1,
        totalLogLines: 1,
        earliestLogOffset: 0,
        logResetRequired: false,
    });
    await flushMicrotasks(4);
    mounted.commit();

    pollTimer.fn();
    await flushMicrotasks(4);
    mounted.commit();
    assert.deepEqual(logRequests, ['/tasks/cmd-1/logs', '/tasks/cmd-1/logs?since=1']);
    assert.match(textOf(mounted.tree()), /first-line\nsecond-line/);
    mounted.unmount();
});

// ============================================================================
// P2-16A / P2-16B / P2-18：设置页错误可见、加载失败可重试/返回、gateTimeoutMs 自由编辑与夹取
// ============================================================================

test('P2-16A/B 与 P2-18：设置加载失败不卡死且可重试/返回，保存失败可见，gateTimeoutMs 按 2s–3600s 夹取', async () => {
    const { clampGateTimeoutMs } = loadClientSuite().loadModule('./settings-view.js');
    assert.equal(clampGateTimeoutMs('1'), 2000);
    assert.equal(clampGateTimeoutMs('2'), 2000);
    assert.equal(clampGateTimeoutMs('120'), 120_000);
    assert.equal(clampGateTimeoutMs('3600'), 3_600_000);
    assert.equal(clampGateTimeoutMs('9999'), 3_600_000);
    assert.equal(clampGateTimeoutMs(''), 600_000);

    let settingsCalls = 0;
    let putError = true;
    let lastPutBody = null;

    const app = createLocalAppFixture(async (req) => {
        if (req.path === '/health') {
            return {
                app: 'dsh-code-review',
                version: '1.0.0',
                configured: true,
                repoRoot: '/repo',
                owner: 'alice',
                vcsType: 'git',
                currentBase: 'abc1234567890',
                diagnostics: [],
                counts: {},
            };
        }
        if (req.path === '/settings' && req.method === 'GET') {
            settingsCalls += 1;
            // 启动阶段首次加载与第一次点「设置」均失败，验证 P2-16B 无 settings 时的恢复入口
            if (settingsCalls <= 2) {
                return { status: 500, body: { error: { message: '读取设置失败-500' } } };
            }
            return {
                configured: true,
                settings: makeSettings(),
                validation: { ok: true, errors: [], vcsType: 'git' },
                suggestedOwner: 'alice',
                runners: [],
            };
        }
        if (req.path === '/settings' && req.method === 'PUT') {
            lastPutBody = req.body;
            if (putError) {
                return { status: 409, body: { error: { message: '保存设置被拒绝-409' } } };
            }
            return { ok: true };
        }
        if (req.path === '/queue') {
            return {
                configured: true,
                items: [],
                errors: [],
                currentBase: 'abc1234567890',
                counts: {},
                owner: 'alice',
                me: 'alice',
            };
        }
        if (req.path === '/findings') return { findings: [], errors: [] };
        return {};
    });

    await app.settle();
    // P2-16B：点击顶栏「设置」遇 GET /settings 失败不抛未捕获拒绝，显示错误 + 重试 + 返回
    app.button('设置').props.onClick();
    await app.settle();
    assert.match(app.text(), /读取设置失败-500/);
    assert.ok(app.button('重新加载设置'));
    assert.ok(app.button('返回评审'));

    // 点击「重新加载设置」恢复表单
    app.button('重新加载设置').props.onClick();
    await app.settle();
    assert.match(app.text(), /本地设置/);

    // P2-18：键入 '1'、''、'120' 不实时弹回 60/600，提交时直接保存 120000ms
    const findTimeoutInput = () =>
        app.nodes().find((n) => n.type === 'input' && n.props?.type === 'number');
    findTimeoutInput().props.onChange({ target: { value: '1' } });
    app.mounted.commit();
    assert.equal(findTimeoutInput().props.value, '1');
    findTimeoutInput().props.onChange({ target: { value: '' } });
    app.mounted.commit();
    assert.equal(findTimeoutInput().props.value, '');
    findTimeoutInput().props.onChange({ target: { value: '120' } });
    app.mounted.commit();
    assert.equal(findTimeoutInput().props.value, '120');

    // P2-16A：PUT /settings 失败时在设置页顶部显著渲染错误信息
    app.button('保存').props.onClick();
    await app.settle();
    assert.equal(lastPutBody?.gateTimeoutMs, 120_000);
    assert.match(app.text(), /保存设置被拒绝-409/);

    // 失焦夹取边界：'1' -> '2'，'5000' -> '3600'
    findTimeoutInput().props.onChange({ target: { value: '1' } });
    app.mounted.commit();
    findTimeoutInput().props.onBlur();
    app.mounted.commit();
    assert.equal(findTimeoutInput().props.value, '2');

    findTimeoutInput().props.onChange({ target: { value: '5000' } });
    app.mounted.commit();
    findTimeoutInput().props.onBlur();
    app.mounted.commit();
    assert.equal(findTimeoutInput().props.value, '3600');

    putError = false;
    app.button('保存').props.onClick();
    await app.settle();
    assert.equal(lastPutBody?.gateTimeoutMs, 3_600_000);
    app.unmount();
});

// ============================================================================
// P2-17：本地增量对比模式下禁用 LEFT 侧行内评论入口
// ============================================================================

test('P2-17：本地 DiffView 在增量对比模式下禁用 LEFT 侧评论并清理残留 LEFT 草稿', () => {
    const suite = loadClientSuite();
    const { React, mount } = createMiniReact();
    const RichText = suite.loadModule('./rich-text.js').createRichText(React);
    const DiffView = suite.loadModule('./diff-view.js').createDiffView(React, RichText);
    const detail = makeCandidateDetail();
    const diffFiles = protocol.parseUnifiedDiff(detail.patchText);

    let mode = 'full';
    let layout = 'split';
    let draft = { file: 'src/foo.ts', line: 1, text: '旧左列草稿', side: 'LEFT' };

    const mounted = mount(() =>
        React.createElement(DiffView, {
            detail,
            selectedOption: detail.selectedOption,
            currentPatchId: 2,
            previousPatches: [detail.candidate.meta.patches[0]],
            diff: {
                mode,
                unifiedDiff: detail.patchText,
                fromRevision: mode === 'incremental' ? 1 : null,
                toRevision: 2,
                fromBase: 'abc1234567890',
                toBase: 'abc1234567890',
                resolutionMode: null,
                notes: [],
            },
            diffFiles,
            diffMode: mode,
            setDiffMode: (next) => {
                mode = next;
            },
            diffFrom: 1,
            setDiffFrom: () => {},
            diffLayout: layout,
            setDiffLayout: (next) => {
                layout = next;
            },
            diffWidth: 1200,
            diffLoading: false,
            diffCardRef: { current: null },
            canAct: true,
            draft,
            setDraft: (next) => {
                draft = next;
            },
            onAddComment: async () => true,
            onSetCommentStatus: async () => undefined,
        }),
    );

    const plusNodes = () =>
        collectNodes(mounted.tree()).filter((n) => n.props?.className === 'dcr-plus');

    // full + split 模式允许 LEFT 与 RIGHT
    mounted.commit();
    assert.ok(plusNodes().some((n) => String(n.props.title).includes('LEFT')));
    assert.ok(plusNodes().some((n) => String(n.props.title).includes('RIGHT')));

    // 切到 incremental + split：禁用 LEFT，保留 RIGHT，且自动清除残留 LEFT 草稿
    mode = 'incremental';
    mounted.commit();
    assert.equal(draft, null, '切到增量对比模式时应清除残留 LEFT 草稿');
    assert.equal(
        plusNodes().some((n) => String(n.props.title).includes('LEFT')),
        false,
    );
    assert.ok(plusNodes().some((n) => String(n.props.title).includes('RIGHT')));

    // incremental + unified 同样禁用 LEFT、保留 RIGHT
    layout = 'unified';
    mounted.commit();
    assert.equal(
        plusNodes().some((n) => String(n.props.title).includes('LEFT')),
        false,
    );
    assert.ok(plusNodes().some((n) => String(n.props.title).includes('RIGHT')));
    mounted.unmount();
});

// ============================================================================
// P2-20A / P2-20B：双端队列页 FindingCard 与 queue.items 筛选一致 + 规范路径段前缀匹配
// ============================================================================

test('P2-20A/B：本地 filterQueueFindings 对齐 queue.items 且目录筛选使用路径段前缀匹配', () => {
    const { filterQueueFindings } = loadClientSuite().loadModule('./queue-view.js');
    const fSrc = makeFinding({
        id: '2026-11/src-a',
        title: '核心模块问题',
        module: 'src/core',
        targetFiles: ['./src/core/a.ts'],
    });
    const fDocs = makeFinding({
        id: '2026-11/docs-src',
        title: '文档误命中测试',
        module: 'docs',
        targetFiles: ['docs/src-notes.md'],
    });
    const baseFilter = {
        owner: '',
        statuses: '',
        text: '',
        tag: '',
        dir: 'src',
        createdAfter: '',
        createdBefore: '',
    };

    // 目录前缀 src 应命中 ./src/core/a.ts，不得子串误中 docs/src-notes.md
    const byDir = filterQueueFindings([fSrc, fDocs], baseFilter, null);
    assert.deepEqual(
        byDir.map((f) => f.id),
        ['2026-11/src-a'],
    );

    // tag/createdAfter/createdBefore 与服务端已筛选 queue.items 严格对齐
    const byQueue = filterQueueFindings(
        [fSrc, fDocs],
        { ...baseFilter, dir: '', tag: 'security', createdAfter: '2026-11-14T00:00' },
        [makeQueueSummary({ id: '2026-11/src-a' })],
    );
    assert.deepEqual(
        byQueue.map((f) => f.id),
        ['2026-11/src-a'],
    );
});

test('P2-20A：中央 Web Queue.tsx 的 FindingCard 完整涵盖 dir/tag/createdAfter/createdBefore', () => {
    const { React, mount } = createMiniReact();
    const UserContext = { _value: { userId: 'u1', reviewIdentity: '' } };
    const renderedFindingIds = [];
    const renderedItemIds = [];

    const { Queue } = loadWebView('apps/web/src/views/Queue.tsx', {
        React,
        modules: {
            'react-router-dom': { useNavigate: () => () => {} },
            '@tanstack/react-query': {
                useQueryClient: () => ({ invalidateQueries: async () => undefined }),
                useMutation: () => ({ isPending: false, mutate: () => {} }),
            },
            '../api.js': { command: async () => ({}) },
            '../App.module.css': { default: {} },
            '../components/CandidateList.js': {
                CandidateList: ({ items }) => {
                    renderedItemIds.length = 0;
                    renderedItemIds.push(...items.map((x) => x.id));
                    return null;
                },
            },
            '../components/FindingCard.js': {
                FindingCard: ({ finding }) => {
                    renderedFindingIds.push(finding.id);
                    return null;
                },
            },
            '../components/Common.js': {
                ErrorBox: () => null,
                Heading: ({ children }) => children,
                label: (v) => v,
                Panel: ({ children }) => children,
                time: (v) => v,
                UserContext,
                useProjects: () => ({
                    isPending: false,
                    data: {
                        projects: [
                            {
                                project: { projectId: 'p1', name: 'P1', enabled: true },
                                online: true,
                                writable: true,
                                snapshot: {
                                    queue: [
                                        makeQueueSummary({
                                            id: '2026-11/match',
                                            owner: 'alice',
                                            tags: ['security'],
                                            targetFiles: ['src/auth/login.ts'],
                                            createdAt: '2026-11-16T00:00:00Z',
                                        }),
                                        makeQueueSummary({
                                            id: '2026-11/wrong-tag',
                                            owner: 'alice',
                                            tags: ['perf'],
                                            targetFiles: ['src/auth/cache.ts'],
                                            createdAt: '2026-11-16T00:00:00Z',
                                        }),
                                        makeQueueSummary({
                                            id: '2026-11/wrong-dir',
                                            owner: 'alice',
                                            tags: ['security'],
                                            targetFiles: ['docs/src-auth.md'],
                                            createdAt: '2026-11-16T00:00:00Z',
                                        }),
                                    ],
                                    findings: [
                                        makeFinding({
                                            id: '2026-11/match',
                                            owner: 'alice',
                                            targetFiles: ['src/auth/login.ts'],
                                        }),
                                        makeFinding({
                                            id: '2026-11/wrong-tag',
                                            owner: 'alice',
                                            targetFiles: ['src/auth/cache.ts'],
                                        }),
                                        makeFinding({
                                            id: '2026-11/wrong-dir',
                                            owner: 'alice',
                                            targetFiles: ['docs/src-auth.md'],
                                        }),
                                    ],
                                },
                            },
                        ],
                    },
                }),
            },
        },
    });

    const mounted = mount(() => React.createElement(Queue, {}));
    mounted.commit();
    const inputByPlaceholder = (ph) =>
        collectNodes(mounted.tree()).find((n) => n.type === 'input' && n.props?.placeholder === ph);

    renderedFindingIds.length = 0;
    inputByPlaceholder('如 security').props.onChange({ target: { value: 'security' } });
    mounted.commit();
    inputByPlaceholder('如 src/host').props.onChange({ target: { value: 'src/auth' } });
    renderedFindingIds.length = 0;
    mounted.commit();

    assert.deepEqual(renderedItemIds, ['2026-11/match']);
    assert.deepEqual(renderedFindingIds, ['2026-11/match']);
    mounted.unmount();
});

// ============================================================================
// P2-20C & P2-22：本地详情页渲染 human_decisions[].note + 已有未解决评论直接发起修订/导出提示词
// ============================================================================

test('P2-20C 与 P2-22：渲染 human_decisions[].note，且已有未解决评论时无需新草稿直接调用 /fix-session 与 /fix-prompt', async () => {
    const detailWithInlineComment = makeCandidateDetail({
        humanDecisions: [{ id: 'd1', question: '确认兼容性', note: '必须保留 v1 JSON 字段名称' }],
        comments: [
            {
                id: 'c1',
                author: 'alice',
                content: '请补充空值保护',
                file: 'src/foo.ts',
                line: 2,
                side: 'RIGHT',
                optionId: 'opt-a',
                patchId: 2,
                revision: 1,
                status: 'unresolved',
                createdAt: '2026-12-01T01:00:00Z',
            },
        ],
    });

    const app = createLocalAppFixture(async (req) => {
        if (req.path === '/health') {
            return {
                app: 'dsh-code-review',
                version: '1.0.0',
                configured: true,
                repoRoot: '/repo',
                owner: 'alice',
                vcsType: 'git',
                currentBase: 'abc1234567890',
                diagnostics: [],
                counts: { pending: 1 },
            };
        }
        if (req.path === '/settings') {
            return {
                configured: true,
                settings: makeSettings(),
                validation: { ok: true, errors: [], vcsType: 'git' },
                suggestedOwner: 'alice',
                runners: [],
            };
        }
        if (req.path === '/queue') {
            return {
                configured: true,
                items: [makeQueueSummary()],
                errors: [],
                currentBase: 'abc1234567890',
                counts: { pending: 1 },
                owner: 'alice',
                me: 'alice',
            };
        }
        if (req.path === '/findings') return { findings: [], errors: [] };
        if (req.path === '/candidate') return detailWithInlineComment;
        if (req.path === '/diff') {
            return {
                mode: 'full',
                unifiedDiff: detailWithInlineComment.patchText,
                fromRevision: null,
                toRevision: 2,
                fromBase: null,
                toBase: 'abc1234567890',
                resolutionMode: null,
                notes: [],
            };
        }
        if (req.path === '/fix-session') {
            return { sessionId: 'sess-99', title: '提案修订', revision: 1 };
        }
        if (req.path === '/fix-prompt') {
            return { prompt: 'MODE-B-PROMPT-TEXT' };
        }
        return {};
    });

    await app.settle();
    app.nodes()
        .find((n) => n.props?.className === 'dcr-item')
        .props.onClick();
    await app.settle();

    // P2-20C：主判断区与审批面板均渲染 decision.note
    assert.match(app.text(), /必须保留 v1 JSON 字段名称/);
    app.button('批准并应用').props.onClick();
    app.mounted.commit();
    assert.ok(
        app.text().split('必须保留 v1 JSON 字段名称').length >= 3,
        '审批面板与主人工判断区均应渲染 human_decisions[].note',
    );

    // P2-22：空草稿下直接发起修订会话
    const launchBtn = app.button('基于已有意见新建修订会话');
    assert.ok(launchBtn, '已有未解决评论时应展示直接发起修订会话按钮');
    assert.equal(launchBtn.props.disabled, false);
    launchBtn.props.onClick();
    await app.settle();

    assert.equal(
        app.requests.some((r) => r.path === '/comments' || r.path === '/comments/batch'),
        false,
        '无新草稿时不应发送冗余评论请求',
    );
    assert.equal(
        app.requests.some((r) => r.method === 'POST' && r.path === '/fix-session'),
        true,
    );
    assert.match(app.text(), /已创建修订会话/);

    // 切换至「导出提示词」后无需草稿直接导出 /fix-prompt
    app.button('导出提示词').props.onClick();
    app.mounted.commit();
    const exportBtn = app.button('基于已有意见导出修订提示词');
    assert.ok(exportBtn);
    assert.equal(exportBtn.props.disabled, false);
    exportBtn.props.onClick();
    await app.settle();

    assert.equal(
        app.requests.some((r) => r.method === 'GET' && r.path === '/fix-prompt'),
        true,
    );
    const promptArea = app.nodes().find((n) => n.type === 'textarea' && n.props?.readOnly === true);
    assert.ok(promptArea, '应渲染只读提示词 textarea');
    assert.match(String(promptArea.props.value ?? ''), /MODE-B-PROMPT-TEXT/);
    app.unmount();
});

// ============================================================================
// P2-23B：中央 Web 无评论草稿但勾选人工判断或展开审批面板时，4s 轮询更新触发过期横幅与写锁
// ============================================================================

test('P2-23B：中央 Web 勾选人工判断或展开审批面板期间版本更新，展示页面级过期横幅、保留勾选并锁定写入', () => {
    const { React, mount } = createMiniReact();
    const UserContext = { _value: { userId: 'u1', reviewIdentity: 'alice' } };
    let snapshot = 'snap-1';
    let currentValue = makeCandidateDetail({
        recordRevision: 1,
        updatedAt: '2026-12-01T01:00:00Z',
        humanDecisions: [{ id: 'd1', question: '确认兼容性', note: '检查字段' }],
    });
    let refetchCount = 0;
    let lastFindingCardWritable = null;

    const { CandidatePage } = loadWebView('apps/web/src/views/CandidatePage.tsx', {
        React,
        modules: {
            'react-router-dom': {
                Link: ({ children }) => children,
                useNavigate: () => () => {},
                useParams: () => ({ projectId: 'p1', '*': '2026-11/sample-issue' }),
                useSearchParams: () => [new URLSearchParams()],
            },
            '@tanstack/react-query': {
                useQueryClient: () => ({ invalidateQueries: async () => undefined }),
                useMutation: () => ({ isPending: false, mutate: () => {} }),
                useQuery: ({ queryKey }) => {
                    if (queryKey[0] === 'project') {
                        return {
                            data: {
                                project: {
                                    projectId: 'p1',
                                    name: 'P1',
                                    target: 'master',
                                    vcsType: 'git',
                                },
                                writable: true,
                                vcsSnapshot: snapshot,
                                freshness: 'synced',
                            },
                            refetch: async () => {
                                refetchCount += 1;
                            },
                        };
                    }
                    if (queryKey[0] === 'candidate') {
                        return {
                            isPending: false,
                            data: currentValue,
                            refetch: async () => {
                                refetchCount += 1;
                            },
                        };
                    }
                    return { isPending: false, isFetching: false, data: undefined };
                },
            },
            'react-markdown': { default: ({ children }) => children },
            '../api.js': {
                command: async () => ({}),
                detail: async () => ({}),
                request: async () => ({}),
            },
            '../App.module.css': { default: {} },
            '../components/Common.js': {
                Badge: () => null,
                Empty: ({ children }) => children,
                ErrorBox: () => null,
                Heading: ({ children }) => children,
                label: (v) => v,
                Panel: ({ children }) => children,
                time: (v) => v,
                UserContext,
            },
            '../components/FindingCard.js': {
                FindingCard: ({ writable }) => {
                    lastFindingCardWritable = writable;
                    return null;
                },
            },
            '../Diff.js': { Diff: () => null },
        },
    });

    const mounted = mount(() => React.createElement(CandidatePage, {}));
    mounted.commit();
    const findNodes = () => collectNodes(mounted.tree());
    const findCheckbox = () =>
        findNodes().find((n) => n.type === 'input' && n.props?.type === 'checkbox');
    const findButton = (label) =>
        findNodes().find((n) => n.type === 'button' && textOf(n).includes(label));

    // 场景 1：无评论草稿，勾选人工判断项 d1 后，后台 4s 轮询推进版本至 recordRevision=2
    findCheckbox().props.onChange({ target: { checked: true } });
    mounted.commit();
    assert.equal(findCheckbox().props.checked, true);

    snapshot = 'snap-2';
    currentValue = makeCandidateDetail({
        recordRevision: 2,
        updatedAt: '2026-12-01T02:00:00Z',
        humanDecisions: [{ id: 'd1', question: '确认兼容性', note: '检查字段' }],
    });
    mounted.commit();

    // 必须展示页面级过期横幅、保留用户勾选、禁用输入与写操作
    const alertBanner = findNodes().find((n) => n.props?.role === 'alert');
    assert.ok(alertBanner, '无草稿但勾选人工判断时遇版本变更应展示页面级过期横幅');
    assert.match(textOf(alertBanner), /当前页面已锁定提交/);
    assert.equal(findCheckbox().props.checked, true, '过期期间必须保留用户已勾选的人工判断');
    assert.equal(findCheckbox().props.disabled, true, '过期期间必须锁定人工判断修改');
    assert.equal(findButton('批准并应用').props.disabled, true);
    assert.equal(lastFindingCardWritable, false);

    // 点击「重新加载并重绑」后解除过期锁并触发重新加载
    findButton('重新加载并重绑').props.onClick();
    mounted.commit();
    assert.equal(refetchCount, 2);
    assert.equal(
        findNodes().some((n) => n.props?.role === 'alert'),
        false,
    );
    assert.equal(findButton('批准并应用').props.disabled, false);

    // 场景 2：无评论草稿、未勾选人工判断，仅展开审批面板时遇版本变更同样触发页面级过期横幅与写锁
    findButton('批准并应用').props.onClick();
    mounted.commit();
    assert.ok(findButton('确认批准并交付'));

    snapshot = 'snap-3';
    currentValue = makeCandidateDetail({
        recordRevision: 3,
        updatedAt: '2026-12-01T03:00:00Z',
        humanDecisions: [{ id: 'd1', question: '确认兼容性', note: '检查字段' }],
    });
    mounted.commit();

    assert.ok(
        findNodes().some((n) => n.props?.role === 'alert'),
        '已展开审批面板时遇版本变更应展示页面级过期横幅',
    );
    assert.equal(findButton('确认批准并交付').props.disabled, true);
    assert.equal(lastFindingCardWritable, false);

    // 点击「已核对，绑定到当前版本」后解除过期锁并保留已展开面板
    findButton('已核对，绑定到当前版本').props.onClick();
    mounted.commit();
    assert.equal(
        findNodes().some((n) => n.props?.role === 'alert'),
        false,
    );
    assert.ok(findButton('确认批准并交付'));
    mounted.unmount();
});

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
    const status = overrides.status ?? 'open';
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
                  status,
                  pause: null,
                  verification: null,
                  resolution: null,
                  hasFailedAttempt: false,
                  allOptionsBanned: false,
                  issueKind: 'repair',
                  dependsOn: null,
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
                pause: null,
                verification: null,
                resolution: null,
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
        health: 'ok',
        status: 'open',
        pause: null,
        verification: null,
        resolution: null,
        hasFailedAttempt: false,
        allOptionsBanned: false,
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
        status: 'open',
        pause: null,
        verification: null,
        resolution: null,
        hasFailedAttempt: false,
        allOptionsBanned: false,
        issueKind: 'repair',
        dependsOn: null,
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

    const mounted = mount(() => React.createElement(App, { onRepoChange: () => {} }));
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
                listReviewUsers: async () => ({ users: [] }),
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

test('AC-ROUTING-01 / G8：中央 Web 支持 Owner 主动派发负责人，非 Owner 可发表意见评论但不可改状态/批准', () => {
    const dispatched = [];
    const renderAs = (currentIdentity) => {
        const { React, mount } = createMiniReact();
        const UserContext = {
            _value: { userId: `u-${currentIdentity}`, reviewIdentity: currentIdentity },
        };
        const value = makeCandidateDetail({
            recordRevision: 1,
            updatedAt: '2026-12-01T01:00:00Z',
            comments: [
                {
                    id: 'c1',
                    author: 'alice',
                    createdAt: '2026-12-01T01:00:00Z',
                    revision: 1,
                    content: '已有意见',
                    status: 'unresolved',
                },
            ],
        });
        const prevWindow = globalThis.window;
        globalThis.window = { confirm: () => true };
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
                    useMutation: ({ mutationFn }) => ({
                        isPending: false,
                        mutate: (vars) => {
                            dispatched.push(vars);
                            return mutationFn?.(vars);
                        },
                    }),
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
                                    vcsSnapshot: 'snap-1',
                                    freshness: 'synced',
                                },
                            };
                        }
                        if (queryKey[0] === 'candidate') return { isPending: false, data: value };
                        if (queryKey[0] === 'review-users') {
                            return {
                                data: {
                                    users: [{ reviewIdentity: 'alice' }, { reviewIdentity: 'bob' }],
                                },
                            };
                        }
                        return { isPending: false, isFetching: false, data: undefined };
                    },
                },
                'react-markdown': { default: ({ children }) => children },
                '../api.js': {
                    command: async () => ({ command: { commandId: 'cmd-1', state: 'completed' } }),
                    detail: async () => ({}),
                    listReviewUsers: async () => ({
                        users: [{ reviewIdentity: 'alice' }, { reviewIdentity: 'bob' }],
                    }),
                    request: async () => ({}),
                },
                '../App.module.css': { default: {} },
                '../components/Common.js': {
                    Badge: () => null,
                    Empty: ({ children }) => children,
                    ErrorBox: () => null,
                    FailedGatesSummary: () => null,
                    Heading: () => null,
                    Panel: ({ children }) => children,
                    candidateUrl: () => '/c',
                    label: (v) => v,
                    time: (v) => v,
                    UserContext,
                },
                '../components/FindingCard.js': { FindingCard: () => null },
                '../Diff.js': { Diff: () => null },
            },
        });
        const mounted = mount(() => React.createElement(CandidatePage, {}));
        mounted.commit();
        return {
            mounted,
            cleanup: () => {
                mounted.unmount();
                globalThis.window = prevWindow;
            },
        };
    };

    // 1) Owner (alice) 视角：可见派发下拉与按钮，点击后以 takeover + owner='bob' 派发
    const ownerView = renderAs('alice');
    const ownerNodes = collectNodes(ownerView.mounted.tree());
    const assignSelect = ownerNodes.find(
        (n) => n.type === 'select' && n.props?.['aria-label'] === '派发目标负责人',
    );
    const assignBtn = ownerNodes.find(
        (n) => n.type === 'button' && textOf(n).includes('派发负责人'),
    );
    assert.ok(assignSelect && assignBtn, 'Owner 在多评审用户场景下必须看到派发负责人控件');
    assignBtn.props.onClick();
    assert.equal(dispatched.at(-1)?.operation, 'takeover');
    assert.equal(dispatched.at(-1)?.payload?.owner, 'bob');
    ownerView.cleanup();

    // 2) 非 Owner (bob) 视角：不可派发/批准/改评论状态，但切换到意见页签输入评论后可提交意见
    const nonOwnerView = renderAs('bob');
    const findNonOwner = () => collectNodes(nonOwnerView.mounted.tree());
    assert.equal(
        findNonOwner().some((n) => n.type === 'button' && textOf(n).includes('派发负责人')),
        false,
    );
    assert.equal(
        findNonOwner().find((n) => n.type === 'button' && textOf(n).includes('批准并应用'))?.props
            ?.disabled,
        true,
    );
    findNonOwner()
        .find((n) => n.type === 'button' && textOf(n).includes('意见'))
        .props.onClick();
    nonOwnerView.mounted.commit();
    assert.equal(
        findNonOwner().some(
            (n) => n.type === 'select' && n.props?.['aria-label'] === '评论处理状态',
        ),
        false,
        '非 Owner 不得看到评论状态切换控件',
    );
    const textarea = findNonOwner().find((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '建议补充边界测试' } });
    nonOwnerView.mounted.commit();
    const submitBtn = findNonOwner().find(
        (n) => n.type === 'button' && textOf(n).trim() === '提交意见',
    );
    assert.equal(submitBtn.props.disabled, false, '非 Owner 输入评论后必须允许提交意见');
    nonOwnerView.cleanup();
});

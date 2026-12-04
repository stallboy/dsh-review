import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as jsx from 'react/jsx-runtime';
import Markdown from 'react-markdown';
import ts from 'typescript';
import * as protocol from '../packages/protocol/dist/index.js';
import { parseDiff } from '../apps/web/src/diff-parser.ts';

const webSrcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/web/src');

function loadComponent(source, globals = {}) {
    const javascript = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true,
        },
    }).outputText;
    const module = { exports: {} };
    const context = vm.createContext({
        exports: module.exports,
        require: (name) =>
            name === 'react'
                ? { useMemo: (fn) => fn(), useCallback: (fn) => fn }
                : name === 'react/jsx-runtime'
                  ? jsx
                  : name === '@dsh-review/protocol'
                    ? protocol
                    : name.endsWith('diff-parser.js')
                      ? { parseDiff }
                      : { default: {} },
        ...globals,
    });
    vm.runInContext(javascript, context);
    return context;
}

function loadCandidateModule(modules, globals) {
    const cache = new Map();
    const resolveLocal = (fromFile, spec) => {
        const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ''));
        for (const ext of ['.tsx', '.ts']) {
            if (existsSync(`${base}${ext}`)) return `${base}${ext}`;
        }
        return null;
    };
    const loadFile = (filePath) => {
        if (cache.has(filePath)) return cache.get(filePath).exports;
        const js = ts.transpileModule(readFileSync(filePath, 'utf8'), {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                jsx: ts.JsxEmit.ReactJSX,
                esModuleInterop: true,
            },
        }).outputText;
        const mod = { exports: {} };
        cache.set(filePath, mod);
        const context = vm.createContext({
            exports: mod.exports,
            module: mod,
            URLSearchParams,
            ...globals,
            require: (spec) => {
                if (spec === 'react/jsx-runtime') return jsx;
                if (spec === '@dsh-review/protocol') return protocol;
                if (spec.endsWith('.css')) return { default: {} };
                if (spec in modules) return modules[spec];
                if (spec.startsWith('./') || spec.startsWith('../')) {
                    const resolved = resolveLocal(filePath, spec);
                    if (resolved) {
                        const relFromViews = path
                            .relative(path.join(webSrcRoot, 'views'), resolved)
                            .replaceAll('\\', '/');
                        const relKey = relFromViews.startsWith('.')
                            ? relFromViews.replace(/\.(tsx|ts)$/, '.js')
                            : `./${relFromViews.replace(/\.(tsx|ts)$/, '.js')}`;
                        if (relKey in modules) return modules[relKey];
                        return loadFile(resolved);
                    }
                }
                return { default: {} };
            },
        });
        vm.runInContext(js, context, { filename: filePath });
        return mod.exports;
    };
    return loadFile(path.join(webSrcRoot, 'views/CandidatePage.tsx'));
}

const {
    exports: { Diff },
} = loadComponent(readFileSync(path.join(webSrcRoot, 'Diff.tsx'), 'utf8'));
const patch = String.raw`diff --git "a/src/\344\270\255\346\226\207.ts" "b/src/\344\270\255\346\226\207.ts"
--- "a/src/\344\270\255\346\226\207.ts"
+++ "b/src/\344\270\255\346\226\207.ts"
@@ -1 +1 @@
-old
+new
`;
const nodes = (node) =>
    Array.isArray(node)
        ? node.flatMap(nodes)
        : node && typeof node === 'object' && node.props
          ? [node, ...nodes(node.props.children)]
          : [];
const text = (node) =>
    Array.isArray(node)
        ? node.map(text).join('')
        : node && typeof node === 'object' && node.props
          ? text(node.props.children)
          : String(node ?? '');

function candidateFixture(extra = {}) {
    let index = 0,
        tree;
    const hooks = [],
        effects = [],
        commands = [],
        saved = new Map();
    const meta = {
        recordRevision: 2,
        updatedAt: 'now',
        owner: '张三',
        status: 'open',
        pause: null,
        verification: null,
        resolution: null,
        issueKind: 'repair',
        priority: 'P2',
        title: '测试问题',
        comments: [{ id: 'old-comment', revision: 1, file: '', line: 0, status: 'unresolved' }],
        options: [
            {
                id: 'opt-a',
                currentPatch: 2,
                summary: '修复方案',
                reason: '原因',
                tradeoff: '权衡',
                confidence: 0.9,
                gateChecks: ['npm run verify'],
            },
        ],
        patches: [
            {
                id: 1,
                optionId: 'opt-a',
                patch: '001.patch',
                baseRevision: 'b1',
                sha256: 'a'.repeat(64),
                author: 'ai',
                createdAt: 'now',
            },
            {
                id: 2,
                optionId: 'opt-a',
                patch: '002.patch',
                baseRevision: 'b1',
                sha256: 'b'.repeat(64),
                author: 'ai',
                createdAt: 'now',
            },
        ],
        repairAttempts: [],
        humanDecisions: [],
        approvalHistory: [],
        ...extra.meta,
    };
    const value = {
        selection: { optionId: 'opt-a', patchId: 2 },
        selectedOption: meta.options[0],
        selectedPatch: meta.patches[1],
        selectedPatchBanned: false,
        candidate: { meta, sections: {}, humanJudgment: [], humanJudgmentDeclared: true },
        finding: null,
        comments: [],
        validation: [],
        patchText: patch,
        ...extra.value,
    };
    const useState = (initial) => {
        const slot = index++;
        if (!(slot in hooks)) hooks[slot] = typeof initial === 'function' ? initial() : initial;
        return [
            hooks[slot],
            (next) => {
                hooks[slot] = typeof next === 'function' ? next(hooks[slot]) : next;
            },
        ];
    };
    const Link = () => null;
    const Heading = () => null;
    const Panel = () => null;
    const ErrorBox = () => null;
    const Empty = () => null;
    const Badge = () => null;
    const FindingCard = () => null;
    const leafComponents = new Set([
        Diff,
        Markdown,
        Link,
        Heading,
        Panel,
        ErrorBox,
        Empty,
        Badge,
        FindingCard,
    ]);
    const reactMock = {
        useState,
        useRef: (initial) => useState({ current: initial })[0],
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        useEffect(effect, deps) {
            const slot = index++;
            if (!hooks[slot] || deps.some((item, i) => !Object.is(item, hooks[slot][i]))) {
                hooks[slot] = deps;
                effects.push(effect);
            }
        },
        useContext: () => ({ userId: 'u', reviewIdentity: '张三' }),
    };
    const { CandidatePage } = loadCandidateModule(
        {
            react: reactMock,
            'react-markdown': { default: Markdown },
            'react-router-dom': {
                Link,
                useSearchParams: () => [new URLSearchParams()],
                useParams: () => ({ projectId: 'p', '*': 'candidate-a' }),
                useNavigate: () => () => {},
            },
            '@tanstack/react-query': {
                useQueryClient: () => ({ invalidateQueries: () => {} }),
                useMutation: (options) => ({
                    mutate: (variables) => options.mutationFn(variables),
                }),
                useQuery: (options) =>
                    options.queryKey[0] === 'project'
                        ? {
                              data: {
                                  project: { name: 'test' },
                                  writable: true,
                                  vcsSnapshot: 'snapshot',
                                  freshness: 'synced',
                              },
                          }
                        : options.queryKey[0] === 'candidate'
                          ? { data: value }
                          : {},
            },
            '../api.js': {
                command: (...args) => {
                    commands.push(args);
                    return Promise.resolve({});
                },
                detail: async () => ({}),
                encodePathSegment: encodeURIComponent,
                listReviewUsers: async () => ({ users: [] }),
                request: async () => ({}),
            },
            '../components/Common.js': {
                UserContext: {},
                Heading,
                Panel,
                ErrorBox,
                Empty,
                Badge,
                label: (item) => item,
                time: (item) => item,
            },
            '../components/FindingCard.js': { FindingCard },
            '../Diff.js': { Diff },
        },
        {
            sessionStorage: {
                getItem: (key) => saved.get(key) ?? null,
                setItem: (key, item) => saved.set(key, item),
                removeItem: (key) => saved.delete(key),
            },
        },
    );
    const expand = (node) => {
        if (Array.isArray(node)) return node.map(expand);
        if (node && typeof node === 'object') {
            if (typeof node.type === 'function' && !leafComponents.has(node.type)) {
                return expand(node.type(node.props ?? {}));
            }
            if (node.props && 'children' in node.props) {
                return {
                    ...node,
                    props: { ...node.props, children: expand(node.props.children) },
                };
            }
        }
        return node;
    };
    const render = () => {
        for (let turn = 0; turn < 2; turn++) {
            index = 0;
            tree = expand(CandidatePage());
            while (effects.length) effects.shift()();
        }
    };
    const find = (predicate) => nodes(tree).find(predicate);
    const button = (name) => find((node) => node.type === 'button' && text(node) === name);
    const tab = (name) => {
        button(name).props.onClick();
        render();
    };
    render();
    return {
        button,
        tab,
        commands,
        text: () => text(tree),
        writeComment(content) {
            tab('审核意见 · 1');
            find(
                (node) =>
                    node.type === 'textarea' &&
                    node.props.placeholder === '说明问题、期望行为与验证方式…',
            ).props.onChange({ target: { value: content } });
            render();
        },
        selectAnchor() {
            tab('代码差异');
            find((node) => node.type === Diff).props.onSelect({
                file: 'src/中文.ts',
                line: 1,
                side: 'RIGHT',
                anchor: { snippet: 'new' },
            });
            render();
        },
        removeAnchor() {
            button('移除定位').props.onClick();
            render();
        },
        comment: () =>
            find(
                (node) =>
                    node.type === 'textarea' &&
                    node.props.placeholder === '说明问题、期望行为与验证方式…',
            ).props.value,
        errors: () =>
            nodes(tree)
                .filter((node) => node.props.error)
                .map((node) => node.props.error),
    };
}

test('AC-UI-01 Git C 风格八进制 UTF-8 路径还原为真实中文文件名', () => {
    assert.equal(parseDiff(patch)[0].name, 'src/中文.ts');
    const binary = String.raw`diff --git "a/\344\270\255\346\226\207.bin" "b/\344\270\255\346\226\207.bin"
Binary files differ`;
    assert.equal(parseDiff(binary)[0].name, '中文.bin');
});

test('AC-UI-01 Git 引号与反斜杠转义不破坏相邻八进制及普通路径', () => {
    const escaped = String.raw`--- "a/src/\344\270\255\040\"name\\344.ts"
+++ "b/src/\344\270\255\040\"name\\344.ts"
@@ -1 +1 @@
-old
+new`;
    assert.equal(parseDiff(escaped)[0].name, 'src/中 "name\\344.ts');
    const svn =
        'Index: 目录/文件.ts\n--- 目录/文件.ts\t(revision 1)\n+++ 目录/文件.ts\t(working copy)\n@@ -1 +1 @@\n-old\n+new';
    assert.equal(parseDiff(svn)[0].name, '目录/文件.ts');
    assert.equal(
        parseDiff('--- a/src/普通 文件.ts\n+++ b/src/普通 文件.ts\n@@ -1 +1 @@\n-old\n+new')[0]
            .name,
        'src/普通 文件.ts',
    );
});

test('AC-UI-01 真实差异组件的中文文件评论定位携带已解码路径与正确 side', () => {
    const selected = [];
    const tree = Diff({
        text: patch,
        collapsedFiles: [],
        onCollapsedFilesChange: () => {},
        onSelect: (anchor) => selected.push(anchor),
    });
    for (const button of nodes(tree).filter(
        (node) => node.type === 'button' && node.props.disabled === false,
    ))
        button.props.onClick();
    assert.deepEqual(JSON.parse(JSON.stringify(selected)), [
        { file: 'src/中文.ts', line: 1, side: 'LEFT', anchor: { snippet: 'old' } },
        { file: 'src/中文.ts', line: 1, side: 'RIGHT', anchor: { snippet: 'new' } },
    ]);
});

test('AC-UI-01 SVN Index 路径的 a 与 b 目录保留为真实文件名的一部分', () => {
    for (const name of ['a/中文 文件.ts', 'b/中文.ts']) {
        const svn = `Index: ${name}\n--- ${name}\t(revision 1)\n+++ ${name}\t(working copy)\n@@ -1 +1 @@\n-old\n+new`;
        assert.equal(parseDiff(svn)[0].name, name);
    }
});

test('AC-UI-01 候选页有未提交意见时禁用直接 AI 修复并保留草稿', () => {
    const view = candidateFixture();
    view.writeComment('请检查中文文件');
    assert.equal(view.button('让 AI 按意见修订提案').props.disabled, true);
    assert.match(view.text(), /先提交.*草稿/);
    assert.equal(view.comment(), '请检查中文文件');
    assert.equal(view.commands.length, 0);
    view.writeComment('');
    assert.equal(view.button('让 AI 按意见修订提案').props.disabled, false);
    view.button('让 AI 按意见修订提案').props.onClick();
    assert.deepEqual(JSON.parse(JSON.stringify(view.commands)), [
        [
            'p',
            'ai-fix',
            { id: 'candidate-a', optionId: 'opt-a', patchId: 2 },
            { expectedRevision: 2, expectedOwner: '张三', expectedUpdatedAt: 'now' },
        ],
    ]);
});

test('中央候选详情提供按意见修复入口，移除人工补丁表单', () => {
    const view = candidateFixture();
    assert.ok(view.button('让 AI 按意见修订提案'));
    assert.doesNotMatch(view.text(), /人工提交新补丁|校验并保存人工版本|Unified Diff/);
});

test('AC-UI-01 候选页只有未提交行定位时也不能忽略草稿直接 AI 修复', () => {
    const view = candidateFixture();
    view.selectAnchor();
    assert.equal(view.button('让 AI 按意见修订提案').props.disabled, true);
    assert.match(view.text(), /先提交.*草稿/);
    assert.match(view.text(), /src\/中文.ts:1 · RIGHT/);
    view.removeAnchor();
    assert.equal(view.button('让 AI 按意见修订提案').props.disabled, false);
});

test('AC-UI-01 已批准候选展示派生业务提交及三态诊断并保留历史门禁', () => {
    for (const [lookup, revision, diagnostic] of [
        ['found', 'business-commit-abc', /已找到/],
        ['ambiguous', undefined, /多个.*提交/],
        ['unknown', undefined, /未.*确认|无法.*确认/],
    ]) {
        const view = candidateFixture({
            meta: {
                status: 'closed',
                resolution: 'approved',
                approval: {
                    optionId: 'opt-a',
                    patchId: 2,
                    approvedBy: '李四',
                    approvedAt: 'approved-at',
                    gateResults: [{ command: 'npm run verify', exitCode: 0 }],
                },
            },
            value: { approvalCommitLookup: lookup, approvalCommitRevision: revision },
        });
        assert.match(view.text(), /业务提交/);
        assert.match(view.text(), diagnostic);
        if (revision) assert.ok(view.text().includes(revision));
        assert.equal(view.errors().length, 0);
        view.tab('补丁账本与门禁');
        assert.match(view.text(), /npm run verify/);
        assert.match(view.text(), /当前批准记录.*李四/);
        assert.match(view.text(), /exitCode/);
    }
});

const reportsSource = readFileSync(
    new URL('../apps/web/src/views/Reports.tsx', import.meta.url),
    'utf8',
);

class FakeApiError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function reportsFixture({
    projectId = 'project-a',
    auditId = '20261203-042341-repo',
    vcsSnapshot = 'snap-1',
    projectsPending = false,
    reportState = {},
} = {}) {
    const queryCalls = [];
    const invalidated = [];
    const intervals = [];
    const cleared = [];
    let nextTimerId = 1;
    let effectCleanups = [];
    const hooks = [];
    let hookIndex = 0;

    const moduleExports = loadComponent(reportsSource, {
        setInterval: (fn, ms) => {
            const id = nextTimerId++;
            intervals.push({ id, fn, ms });
            return id;
        },
        clearInterval: (id) => {
            cleared.push(id);
        },
        require: (name) => {
            if (name === 'react/jsx-runtime') return jsx;
            if (name === '@dsh-review/protocol') return protocol;
            if (name === 'react') {
                return {
                    useState: (initial) => [
                        typeof initial === 'function' ? initial() : initial,
                        () => {},
                    ],
                    useEffect: (effect, deps) => {
                        const slot = hookIndex++;
                        if (
                            !hooks[slot] ||
                            deps.some((item, i) => !Object.is(item, hooks[slot][i]))
                        ) {
                            hooks[slot] = deps;
                            const cleanup = effect();
                            if (typeof cleanup === 'function') effectCleanups.push(cleanup);
                        }
                    },
                };
            }
            if (name === 'react-router-dom') {
                return {
                    Link: ({ to, children }) => ({ type: 'a', props: { href: to, children } }),
                    useSearchParams: () => [new URLSearchParams({ projectId, auditId }), () => {}],
                };
            }
            if (name === '@tanstack/react-query') {
                return {
                    useQueryClient: () => ({
                        invalidateQueries: (filter) => {
                            invalidated.push(filter);
                            return Promise.resolve();
                        },
                    }),
                    useQuery: (options) => {
                        queryCalls.push(options);
                        if (options.queryKey[0] === 'report') {
                            return {
                                isPending: false,
                                data: undefined,
                                error: null,
                                refetch: () => Promise.resolve(),
                                ...reportState,
                            };
                        }
                        return { data: { tasks: [] }, error: null, isPending: false };
                    },
                };
            }
            if (name === '../api.js') {
                return {
                    ApiError: FakeApiError,
                    detail: async () => ({}),
                    encodePathSegment: encodeURIComponent,
                    request: async () => ({ tasks: [] }),
                };
            }
            if (name === '../components/Common.js') {
                return {
                    Badge: ({ value }) => ({ type: 'span', props: { children: value } }),
                    candidateUrl: (pid, id) => `/projects/${pid}/candidates/${id}`,
                    Empty: ({ children }) => ({ type: 'div', props: { role: 'empty', children } }),
                    ErrorBox: ({ error }) =>
                        error
                            ? { type: 'div', props: { role: 'alert', children: error.message } }
                            : null,
                    Heading: ({ title, children }) => ({
                        type: 'header',
                        props: { children: [title, children] },
                    }),
                    Panel: ({ title, children }) => ({
                        type: 'section',
                        props: { title, children },
                    }),
                    time: (v) => String(v),
                    useProjects: () => ({
                        isPending: projectsPending,
                        error: null,
                        data: projectsPending
                            ? undefined
                            : {
                                  projects: [
                                      {
                                          project: { projectId: 'project-a', name: '示例项目' },
                                          vcsSnapshot,
                                          snapshot: {
                                              queue: [],
                                              audits: [
                                                  {
                                                      auditId: '20261203-042341-repo',
                                                      scope: '.',
                                                      createdAt: '2026-12-03T04:23:41.000Z',
                                                      issueCount: 2,
                                                  },
                                              ],
                                          },
                                      },
                                  ],
                              },
                    }),
                };
            }
            return { default: {} };
        },
    }).exports;

    const renderTree = (node) => {
        if (Array.isArray(node)) return node.map(renderTree);
        if (node && typeof node === 'object') {
            if (typeof node.type === 'function') return renderTree(node.type(node.props ?? {}));
            if (node.props && 'children' in node.props) {
                return {
                    ...node,
                    props: { ...node.props, children: renderTree(node.props.children) },
                };
            }
        }
        return node;
    };
    const tree = renderTree(moduleExports.Reports());
    const reportOptions = queryCalls.find((call) => call.queryKey[0] === 'report');
    return {
        tree,
        reportOptions,
        invalidated,
        intervals,
        cleared,
        cleanup: () => {
            for (const fn of effectCleanups) fn();
            effectCleanups = [];
        },
        alerts: () => nodes(tree).filter((n) => n.props?.role === 'alert'),
        text: () => text(tree),
    };
}

test('AC-CENTRAL-05 审查报告查询绑定 vcsSnapshot，同报告刷新保留占位数据且跨报告不串数据', () => {
    const view = reportsFixture({ vcsSnapshot: 'snap-2' });
    assert.deepEqual(
        [...view.reportOptions.queryKey],
        ['report', 'project-a', '20261203-042341-repo', 'snap-2'],
    );
    assert.equal(view.reportOptions.enabled, true);
    const prevReport = {
        body: '旧快照报告内容',
        meta: { auditId: '20261203-042341-repo', issues: [] },
    };
    assert.equal(
        view.reportOptions.placeholderData(prevReport, {
            queryKey: ['report', 'project-a', '20261203-042341-repo', 'snap-1'],
        }),
        prevReport,
    );
    assert.equal(
        view.reportOptions.placeholderData(prevReport, {
            queryKey: ['report', 'project-a', '20261202-000000-other', 'snap-1'],
        }),
        undefined,
    );

    const unsynced = reportsFixture({ vcsSnapshot: null });
    assert.equal(unsynced.reportOptions.enabled, false);
    assert.match(unsynced.text(), /项目快照尚未同步/);
});

test('AC-CENTRAL-05 审查报告遇到 snapshot_moved 时不渲染错误红框，而是主动刷新项目快照并展示过渡提示', () => {
    const view = reportsFixture({
        reportState: {
            error: new FakeApiError(409, 'snapshot_moved', '仓库版本已变化，请刷新后查看'),
        },
    });
    assert.equal(view.alerts().length, 0);
    assert.match(view.text(), /仓库版本已更新，正在同步最新快照并重新读取报告/);
    assert.match(view.text(), /立即重试/);
    assert.deepEqual(JSON.parse(JSON.stringify(view.invalidated)), [{ queryKey: ['projects'] }]);
    assert.equal(view.intervals.length, 1);
    view.intervals[0].fn();
    assert.equal(view.invalidated.length, 2);
    view.cleanup();
    assert.deepEqual(view.cleared, [view.intervals[0].id]);

    const realError = reportsFixture({
        reportState: {
            error: new FakeApiError(502, 'query_failed', '节点读取失败，请重试'),
        },
    });
    assert.equal(realError.alerts().length, 1);
    assert.match(realError.text(), /节点读取失败，请重试/);
    assert.equal(realError.invalidated.length, 0);
});

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    CENTRAL_ARCHIVE_PATH,
    CENTRAL_VERSION_PATH,
    type PreviewManifest,
    servePreviewMarket,
} from './preview-market.ts';

interface WorkspaceSpec {
    name: string;
    directory: string;
}

interface PackageManifest extends PreviewManifest {
    files: string[];
    private?: boolean;
}

interface NpmPackItem {
    filename: string;
    [key: string]: unknown;
}

interface PreviewPackage {
    manifest: PackageManifest;
    archive: Buffer;
}

function samePath(left: string, right: string): boolean {
    const norm = (value: string): string => {
        const resolved = path.resolve(value);
        try {
            const real = realpathSync.native
                ? realpathSync.native(resolved)
                : realpathSync(resolved);
            return process.platform === 'win32' ? real.toLowerCase() : real;
        } catch {
            return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        }
    };
    return norm(left) === norm(right);
}

function resolveNpmCli(): string {
    const candidates: Array<string | undefined> = [
        process.env.npm_execpath,
        path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
        path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    ];
    for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
        if (!directory) continue;
        const file = path.join(directory, 'npm');
        if (existsSync(file)) {
            try {
                candidates.push(realpathSync(file));
            } catch {
                // 候选路径不存在或无权解析符号链接时忽略
            }
        }
    }
    const cli = candidates.find(
        (file): file is string =>
            typeof file === 'string' && /\.(?:c?js|mjs)$/.test(file) && existsSync(file),
    );
    if (!cli) throw new Error('未找到 npm CLI，请确认 Node.js/npm 已完整安装');
    return cli;
}

const rawArgv = process.argv.slice(2);
const positional: string[] = [];
let outDirArg = process.env.DSH_PACK_OUT_DIR || '';
let cacheDirArg = process.env.DSH_PACK_CACHE_DIR || '';
let stageRootArg = process.env.DSH_PACK_STAGE_ROOT || '';
for (let i = 0; i < rawArgv.length; i += 1) {
    const token = rawArgv[i];
    if (token === undefined) continue;
    const next = rawArgv[i + 1];
    if (token === '--out-dir' && next) {
        outDirArg = next;
        i += 1;
    } else if (token === '--cache-dir' && next) {
        cacheDirArg = next;
        i += 1;
    } else if (token === '--stage-root' && next) {
        stageRootArg = next;
        i += 1;
    } else {
        positional.push(token);
    }
}

const workspaces: Record<'plugin' | 'central', WorkspaceSpec> = {
    plugin: { name: 'dsh-code-review', directory: 'packages/dsh-plugin' },
    central: { name: '@dsh-review/server', directory: 'apps/server' },
};
const mode = positional[0];
const args = positional.slice(1);
const preview = mode === 'plugin-local-preview';
const lightweight = preview && args.length === 1 && args[0] === '--lightweight';
const downloadable = mode === 'plugin-downloadable';
const local = (preview && !lightweight) || mode === 'plugin-local';
const workspaceKey = local || lightweight || downloadable ? 'plugin' : mode;
const workspace =
    workspaceKey === 'plugin' || workspaceKey === 'central' ? workspaces[workspaceKey] : undefined;
const npmCli = resolveNpmCli();
if (!workspace)
    throw new Error(
        '请通过 npm run pack:plugin、npm run pack:central、npm run pack:local、npm run pack:downloadable 或 npm run preview:market 打包',
    );
if (preview && args.length && !lightweight)
    throw new Error('用法：npm run preview:market -- --lightweight，省略参数则预览整合包');

function releaseUrl(input: string): URL {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
        throw new Error('下载版须使用公开的 HTTPS 附件目录和版本文件地址');
    }
    return url;
}

if (downloadable && args.length !== 2)
    throw new Error('用法：npm run pack:downloadable -- <HTTPS 附件目录> <HTTPS 版本文件 URL>');
const releaseBase = downloadable && args[0] ? releaseUrl(args[0]) : null;
const releaseVersion = downloadable && args[1] ? releaseUrl(args[1]) : null;
if (releaseBase && !releaseBase.pathname.endsWith('/')) releaseBase.pathname += '/';
const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const destination = outDirArg
    ? path.resolve(outDirArg)
    : fileURLToPath(new URL('../dist/', import.meta.url));
const cacheDir = cacheDirArg ? path.resolve(cacheDirArg) : path.join(root, '.npm-cache');
const scratch = stageRootArg ? path.resolve(stageRootArg) : path.join(root, '.tmp');
await mkdir(destination, { recursive: true });

function npm(npmArgs: readonly string[], cwd: string): string {
    const result = spawnSync(process.execPath, [npmCli, ...npmArgs], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout;
}

async function stageWorkspace(
    targetWorkspace: WorkspaceSpec,
    stageDir: string,
): Promise<PackageManifest> {
    const source = path.join(root, targetWorkspace.directory);
    const manifest = JSON.parse(
        await readFile(path.join(source, 'package.json'), 'utf8'),
    ) as PackageManifest;
    for (const entry of ['package.json', ...manifest.files]) {
        await cp(path.join(source, entry), path.join(stageDir, entry), { recursive: true });
    }
    const modules = path.join(root, 'node_modules');
    const dependencies = npm(
        ['ls', '--all', '--omit=dev', '--parseable', '--workspace', targetWorkspace.name],
        root,
    )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
    for (const directory of dependencies) {
        if (
            samePath(directory, root) ||
            samePath(directory, path.join(modules, targetWorkspace.name))
        )
            continue;
        const resolvedDir =
            process.platform === 'win32'
                ? path.resolve(directory).toLowerCase()
                : path.resolve(directory);
        const resolvedModules =
            process.platform === 'win32'
                ? path.resolve(modules).toLowerCase()
                : path.resolve(modules);
        const relativeLower = path.relative(resolvedModules, resolvedDir);
        if (relativeLower.startsWith('..') || path.isAbsolute(relativeLower))
            throw new Error(`运行依赖不在 node_modules 内：${directory}`);
        const relative = path.relative(modules, directory);
        await cp(directory, path.join(stageDir, 'node_modules', relative), {
            recursive: true,
            dereference: true,
        });
    }
    return manifest;
}

await mkdir(scratch, { recursive: true });
const stage = await mkdtemp(path.join(scratch, 'pack-'));

function pack(directory: string, output: string): string {
    return npm(
        [
            'pack',
            '--workspaces=false',
            '--pack-destination',
            output,
            '--ignore-scripts',
            '--json',
            '--cache',
            cacheDir,
        ],
        directory,
    );
}

function parseFirstPackedItem(jsonText: string): NpmPackItem {
    const items = JSON.parse(jsonText) as NpmPackItem[];
    const first = items[0];
    if (!first) throw new Error('npm pack 未返回归档元数据');
    return first;
}

async function moveFile(source: string, destinationPath: string): Promise<void> {
    try {
        await rename(source, destinationPath);
    } catch (error) {
        const code =
            error && typeof error === 'object' && 'code' in error
                ? (error as { code?: unknown }).code
                : undefined;
        if (code !== 'EXDEV') throw error;
        await cp(source, destinationPath);
        await rm(source, { force: true });
    }
}

async function packWithRuntimeSource(plugin: string, manifest: PackageManifest): Promise<void> {
    const central = path.join(stage, 'central');
    const { version } = await stageWorkspace(workspaces.central, central);
    const centralPackage = parseFirstPackedItem(pack(central, destination));
    const archive = await readFile(path.join(destination, centralPackage.filename));
    const sha256 = createHash('sha256').update(archive).digest('hex');
    delete manifest.private;
    await writeFile(path.join(plugin, 'package.json'), `${JSON.stringify(manifest, null, 4)}\n`);

    async function packPlugin(url: string, versionUrl: string): Promise<string> {
        const source = { version, size: archive.length, sha256, url, versionUrl };
        await writeFile(
            path.join(plugin, 'assets', 'central-runtime-source.json'),
            `${JSON.stringify(source, null, 4)}\n`,
        );
        return parseFirstPackedItem(pack(plugin, stage)).filename;
    }

    if (lightweight) {
        const { origin } = await servePreviewMarket(
            manifest,
            async (previewOrigin) => {
                const filename = await packPlugin(
                    previewOrigin + CENTRAL_ARCHIVE_PATH,
                    previewOrigin + CENTRAL_VERSION_PATH,
                );
                return readFile(path.join(stage, filename));
            },
            { version, archive },
        );
        console.log(`DSH 市场预览索引：${origin}/index.json`);
        return;
    }

    if (!releaseBase || !releaseVersion) {
        throw new Error('缺少下载版发布地址');
    }
    const filename = await packPlugin(
        new URL(centralPackage.filename, releaseBase).href,
        releaseVersion.href,
    );
    const artifact = `dsh-code-review-downloadable-${manifest.version}.tgz`;
    await moveFile(path.join(stage, filename), path.join(destination, artifact));
    const versionFile = 'dsh-review-central-version.json';
    await writeFile(
        path.join(destination, versionFile),
        `${JSON.stringify({ version }, null, 4)}\n`,
    );
    console.log(
        [artifact, centralPackage.filename, versionFile]
            .map((name) => path.join(destination, name))
            .join('\n'),
    );
}

let previewPackage: PreviewPackage | undefined;
try {
    const directory = path.join(stage, 'package');
    const manifest = await stageWorkspace(workspace, directory);
    if (lightweight || downloadable) {
        await packWithRuntimeSource(directory, manifest);
    } else {
        if (local) {
            await stageWorkspace(
                workspaces.central,
                path.join(directory, 'central-runtime', 'server'),
            );
            delete manifest.private;
            manifest.files = [...manifest.files, 'central-runtime'];
            await writeFile(
                path.join(directory, 'package.json'),
                `${JSON.stringify(manifest, null, 4)}\n`,
            );
        }
        const packDestination = local ? stage : destination;
        let output = pack(directory, packDestination);
        if (local) {
            const packed = JSON.parse(output) as NpmPackItem[];
            const first = packed[0];
            if (!first) throw new Error('npm pack 未返回本地插件包元数据');
            const filename = `dsh-code-review-local-${manifest.version}.tgz`;
            const archivePath = path.join(packDestination, first.filename);
            if (preview) previewPackage = { manifest, archive: await readFile(archivePath) };
            await moveFile(archivePath, path.join(destination, filename));
            first.filename = filename;
            output = `${JSON.stringify(packed, null, 4)}\n`;
        }
        process.stdout.write(output);
    }
} finally {
    await rm(stage, { recursive: true, force: true });
}
if (previewPackage) {
    const { origin } = await servePreviewMarket(previewPackage.manifest, previewPackage.archive);
    console.log(`DSH 市场预览索引：${origin}/index.json`);
}

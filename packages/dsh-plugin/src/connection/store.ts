/**
 * 连接配置与凭据持久化存储原语：
 * - 统一采用随机 UUID 临时文件 + `0o600` 权限 + `rename` 原子替换；
 * - 写入或重命名失败时自动清理临时文件，避免残留凭据碎片。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function readJson<T>(filename: string): Promise<T | null> {
    try {
        return JSON.parse(await readFile(filename, 'utf8')) as T;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new Error(`无法读取插件配置 ${path.basename(filename)}，请检查内容和权限`);
    }
}

export async function saveJson(filename: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, JSON.stringify(value, null, 4), { mode: 0o600 });
        await rename(temporary, filename);
    } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    }
}

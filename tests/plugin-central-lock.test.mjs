import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConnectionController } from '../packages/dsh-plugin/dist/connection/controller.js';

test('并发竞争 SQLite 连接所有权锁时至多一个实例取得配置所有权且释放后可重新获取', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'plugin-sqlite-lock-'));
    const filename = path.join(directory, 'connection-owner.sqlite');
    let a;
    let b;
    let c;
    try {
        a = new ConnectionController({ directory, candidates: async () => [] });
        b = new ConnectionController({ directory, candidates: async () => [] });
        const outcomes = await Promise.allSettled([a.acquire(), b.acquire()]);
        const fulfilled = outcomes.filter((value) => value.status === 'fulfilled');
        const rejected = outcomes.filter((value) => value.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.match(String(rejected[0].reason), /已有活动中央连接/);
        await access(filename);

        await a.stop();
        await b.stop();

        c = new ConnectionController({ directory, candidates: async () => [] });
        await c.acquire();
    } finally {
        await a?.stop();
        await b?.stop();
        await c?.stop();
        await rm(directory, { recursive: true, force: true });
    }
});

test('活动进程互斥且进程异常退出后自动释放所有权', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'plugin-owner-process-'));
    const filename = path.join(directory, 'connection-owner.sqlite');
    const source =
        "import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); process.on('message',()=>{}); process.send({ready:true});";
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, filename], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const contender = new ConnectionController({ directory, candidates: async () => [] });
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('锁进程未就绪')), 5000);
            child.once('message', () => {
                clearTimeout(timer);
                resolve();
            });
            child.once('error', (error) => {
                clearTimeout(timer);
                reject(error);
            });
        });
        await assert.rejects(contender.acquire(), /已有活动中央连接/);
        child.kill();
        await exited;
        await contender.acquire();
        const other = new ConnectionController({ directory, candidates: async () => [] });
        try {
            await assert.rejects(other.acquire(), /已有活动中央连接/);
        } finally {
            await other.stop();
        }
        await access(filename);
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
        await contender.stop();
        await rm(directory, { recursive: true, force: true });
    }
});

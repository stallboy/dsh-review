import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readJson, sendJson } from '../runtime/http-json.js';

export type AuditStageRequest = (
    input: Record<string, unknown>,
    signal: AbortSignal,
) => Promise<unknown>;

export async function openAuditStageChannel(dispatch: AuditStageRequest): Promise<{
    url: string;
    token: string;
    instructions: string;
    redact(line: string): string;
    close(): void;
}> {
    const secret = randomBytes(32).toString('base64url');
    const abort = new AbortController();
    const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (
            req.method !== 'POST' ||
            req.url !== '/' ||
            req.headers.authorization !== `Bearer ${secret}` ||
            !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')
        ) {
            sendJson(res, 404, { error: '阶段入口不可用' });
            return;
        }
        const requestAbort = new AbortController();
        res.once('close', () => {
            if (!res.writableEnded) requestAbort.abort();
        });
        const signal = AbortSignal.any([abort.signal, requestAbort.signal]);
        try {
            const input = await readJson(req);
            signal.throwIfAborted();
            const result = await dispatch(input, signal);
            if (!res.destroyed) sendJson(res, 200, { result });
        } catch (error) {
            if (!res.destroyed) {
                sendJson(res, 409, {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    server.unref();
    const address = server.address();
    if (!address || typeof address === 'string') {
        server.close();
        throw new Error('无法启动本轮审查的本机阶段入口');
    }
    const url = `http://127.0.0.1:${String(address.port)}/`;
    return {
        url,
        token: secret,
        instructions: [
            '## 本机 Host 阶段入口',
            `无 DSH 原生工具时，向 ${url} 发送 POST JSON（Header: Content-Type: application/json 与 Authorization: Bearer ${secret}），勿泄露凭据。`,
            '可用 operation（与五阶段强类型工具同名）：',
            '- `{"operation":"auditHistoryReview","scanOnly":false}`',
            '- `{"operation":"auditScan","taskScope":["."],"scenarios":[...],"questions":[...],"constraints":[...]}`',
            '- `{"operation":"auditVerify","items":[{"subjectId":"L001","question":"中性待证问题","navigation":{"path":"...","line":1},"requirementIndexes":[],"isolate":false}]}`',
            '- `{"operation":"auditPatch","items":[{"subjectId":"L001","auditType":"bugfix","allowedPaths":["..."],"acceptance":["..."],"gateCommands":["..."],"approach":"...","findingId":"...","optionId":"..."}]}`',
            '- `{"operation":"queryAuditHistory","findingId":"..."}`（按需查单条全文或分页历史）',
            '- `{"operation":"publishAuditArtifacts","publication":{...}}`',
            '结果在响应的 `result` 中；若返回 `stopReason:"slice_budget"` 与 `skippedIds`，请继续对剩余项发起下一轮调用；发布成功后立即结束。',
        ].join('\n'),
        redact: (line) => line.replaceAll(secret, '[阶段凭据]'),
        close: () => {
            abort.abort();
            server.close();
            server.closeAllConnections();
        },
    };
}

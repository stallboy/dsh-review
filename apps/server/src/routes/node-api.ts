import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
    entityId,
    ProtocolError,
    record,
    textValue,
    validateRegistration,
} from '@dsh-review/protocol';
import { CentralError } from '../database.js';
import {
    requestBody,
    requireNodeId,
    routeParam,
    type CentralRouteDeps,
} from '../middleware/auth.js';
import { CENTRAL_REGISTRATION_CAPABILITIES } from './auth.js';

function readWorkspaceIssues(value: unknown): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 1000) {
        throw new ProtocolError('bad_request', '无效协议字段：workspaceIssues');
    }
    return Object.fromEntries(
        value.map((item) => {
            const issue = record(item, 'workspaceIssue');
            return [
                entityId(issue.workspaceId, 'workspaceId'),
                textValue(issue.message, 'workspaceIssue.message', 512),
            ];
        }),
    );
}

export function registerNodeApiRoutes(app: FastifyInstance, deps: CentralRouteDeps): void {
    const { database, schedules, commands, snapshots, debugLogQueries } = deps;

    const identify = (req: FastifyRequest): string => {
        const id = requireNodeId(req);
        database.touchNode(id, textValue(requestBody(req).instanceId, 'instanceId'));
        return id;
    };

    app.post('/node-api/v1/register', async (req) => {
        const { workspaceIssues, ...registration } = record(req.body, 'registration');
        return {
            node: database.registerNode(
                requireNodeId(req),
                validateRegistration(registration),
                req.headers['x-dsh-review-admission'] === 'paused',
                readWorkspaceIssues(workspaceIssues),
            ),
            registrationCapabilities: { ...CENTRAL_REGISTRATION_CAPABILITIES },
        };
    });

    app.post('/node-api/v1/status', async (req) => {
        const id = requireNodeId(req);
        const node = database.getNode(id);
        return {
            centralId: database.centralId,
            nodeId: id,
            instanceId: node.instanceId,
            online: node.online,
            activeInstance: database.isActiveNodeInstance(node),
            projects: database.listProjects(id),
            pending: database.pendingNodeCommands(id),
            pendingCommands: database.pendingNodeCommandDetails(id),
        };
    });

    app.post('/node-api/v1/projects/ensure', async (req) => {
        const input = requestBody(req);
        if (
            Object.keys(input).some(
                (key) => !['instanceId', 'workspaceId', 'name', 'enabled', 'restore'].includes(key),
            ) ||
            typeof input.enabled !== 'boolean' ||
            (input.restore !== undefined && typeof input.restore !== 'boolean')
        ) {
            throw new CentralError(422, 'bad_request', '项目接入参数无效');
        }
        const nodeId = requireNodeId(req);
        const workspaceId = entityId(input.workspaceId, 'workspaceId');
        const instanceId = entityId(input.instanceId, 'instanceId');
        const name = textValue(input.name, 'name', 160);
        const enabled = input.enabled;
        const restore = input.restore as boolean | undefined;

        const project = database.transaction(() => {
            const previous = enabled
                ? undefined
                : database.findNodeProjectByWorkspace(nodeId, workspaceId);
            const ensured = database.ensureNodeProject(nodeId, {
                instanceId,
                workspaceId,
                name,
                enabled,
                restore,
            });
            if (previous?.enabled && !ensured.enabled) schedules.rememberMissedWindow(previous);
            return ensured;
        });
        return { project };
    });

    app.post('/node-api/v1/quiesce', async (req) => {
        database.quiesceNode(
            requireNodeId(req),
            entityId(requestBody(req).instanceId, 'instanceId'),
        );
        return { ok: true };
    });

    app.post('/node-api/v1/activate', async (req) => {
        database.activateNode(
            requireNodeId(req),
            entityId(requestBody(req).instanceId, 'instanceId'),
        );
        return { ok: true };
    });

    app.post('/node-api/v1/disconnect', async (req) => {
        database.disconnectNode(
            requireNodeId(req),
            entityId(requestBody(req).instanceId, 'instanceId'),
        );
        return { ok: true };
    });

    app.post('/node-api/v1/heartbeat', async (req) => {
        const id = identify(req);
        return {
            node: database.getNode(id),
            projects: database.listProjects(id),
            registrationCapabilities: { ...CENTRAL_REGISTRATION_CAPABILITIES },
        };
    });

    app.post('/node-api/v1/commands/poll', async (req) => {
        const id = identify(req);
        const input = requestBody(req);
        const capabilities = input.scheduledAuditWorkspaces ?? [];
        if (!Array.isArray(capabilities)) {
            throw new CentralError(422, 'bad_request', '节点审查能力声明无效');
        }
        const workspaces = new Set(
            capabilities.map((workspaceId) => entityId(workspaceId, 'scheduledAuditWorkspaces')),
        );
        const issues = readWorkspaceIssues(input.workspaceIssues);
        if (issues) database.setWorkspaceIssues(id, issues);
        if (Array.isArray(input.snapshotErrors)) {
            const parsedErrors = input.snapshotErrors
                .filter(
                    (item): item is { projectId: string; message: string } =>
                        Boolean(item) &&
                        typeof item === 'object' &&
                        typeof (item as Record<string, unknown>).projectId === 'string' &&
                        typeof (item as Record<string, unknown>).message === 'string',
                )
                .slice(0, 64);
            snapshots.setNodeSyncErrors(id, parsedErrors);
        }
        return {
            ...commands.poll(id, workspaces, input.supportsScheduledAuditNotes === true),
            projects: database.listProjects(id),
            queries: snapshots.pending(id),
            debugLogQueries: debugLogQueries.pending(id),
        };
    });

    app.post('/node-api/v1/commands/:commandId/ack', async (req) => ({
        command: commands.acknowledge(
            identify(req),
            routeParam(req, 'commandId'),
            requestBody(req).supportsScheduledAuditNotes === true,
        ),
    }));

    app.post('/node-api/v1/events', async (req) => {
        const id = identify(req);
        const input = requestBody(req);
        if (!Array.isArray(input.events) || input.events.length > 100) {
            throw new CentralError(422, 'bad_request', '事件批次无效');
        }
        const acks: Record<string, number> = {};
        for (const event of input.events) {
            const result = commands.event(id, event);
            acks[result.commandId] = result.acknowledged;
        }
        return { acks };
    });

    app.post('/node-api/v1/snapshots', async (req) => ({
        snapshot: snapshots.publish(identify(req), requestBody(req).snapshot),
    }));

    app.post('/node-api/v1/queries/results', async (req) => {
        const id = identify(req);
        const input = requestBody(req);
        if (!Array.isArray(input.results) || input.results.length > 20) {
            throw new CentralError(422, 'bad_request', '查询批次无效');
        }
        for (const result of input.results) snapshots.complete(id, result);
        return { ok: true };
    });

    app.post('/node-api/v1/debug-logs/results', async (req) => {
        const id = identify(req);
        const input = requestBody(req);
        if (!Array.isArray(input.results) || input.results.length > 20) {
            throw new CentralError(422, 'bad_request', '调试日志查询批次无效');
        }
        for (const result of input.results) debugLogQueries.complete(id, result);
        return { ok: true };
    });

    app.put('/node-api/v1/artifacts/:hash', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
        if (!Buffer.isBuffer(req.body)) {
            throw new CentralError(422, 'bad_request', '附件需要二进制内容');
        }
        const node = database.getNode(requireNodeId(req));
        if (!node.compatible) {
            throw new CentralError(409, 'protocol_mismatch', '节点尚未兼容注册');
        }
        await snapshots.putArtifact(routeParam(req, 'hash'), req.body);
        return { ok: true };
    });
}

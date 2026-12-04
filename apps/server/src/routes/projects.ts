import type { FastifyInstance } from 'fastify';
import {
    filterFindingViews,
    filterQueueItems,
    textValue,
    type ProjectDetail,
} from '@dsh-review/protocol';
import { CentralError } from '../database.js';
import {
    hasQueryKey,
    readQueryString,
    requestBody,
    requireActor,
    routeParam,
    type CentralRouteDeps,
    type RequestContext,
} from '../middleware/auth.js';

export function registerProjectRoutes(app: FastifyInstance, deps: CentralRouteDeps): void {
    const { database, schedules, snapshots } = deps;

    app.get('/api/v1/nodes', async () => ({ nodes: database.listNodes() }));

    app.post('/api/v1/nodes', async (req, reply) =>
        reply.status(201).send(database.createNode(textValue(requestBody(req).name, 'name', 160))),
    );

    app.post('/api/v1/nodes/:nodeId/revoke', async (req) => {
        database.revokeNode(routeParam(req, 'nodeId'));
        return { ok: true };
    });

    app.get('/api/v1/projects', async () => ({
        projects: database.listProjects().map((project) => {
            const { view, snapshot } = snapshots.viewWithSnapshot(project.projectId);
            return { ...project, ...view, snapshot };
        }),
    }));

    app.post('/api/v1/projects', async (req, reply) => {
        const input = requestBody(req);
        const project = database.bindProject({
            name: textValue(input.name, 'name', 160),
            nodeId: textValue(input.nodeId, 'nodeId'),
            workspaceId: textValue(input.workspaceId, 'workspaceId'),
        });
        return reply.status(201).send({ project });
    });

    app.put('/api/v1/projects/:projectId', async (req) => {
        const projectId = routeParam(req, 'projectId');
        const input = requestBody(req);
        if (Object.keys(input).some((key) => !['name', 'enabled'].includes(key))) {
            throw new CentralError(
                422,
                'bad_request',
                '首期只能修改项目名称或启停状态，不能在线迁移绑定',
            );
        }
        if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
            throw new CentralError(422, 'bad_request', '项目启停值无效');
        }
        const updates = {
            ...(input.name !== undefined ? { name: textValue(input.name, 'name', 160) } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        };
        if (updates.enabled !== false) {
            return { project: database.updateProject(projectId, updates) };
        }
        return {
            project: database.transaction(() => {
                const previous = database.getProject(projectId);
                const project = database.updateProject(projectId, updates);
                if (previous.enabled) schedules.rememberMissedWindow(previous);
                return project;
            }),
        };
    });

    app.get('/api/v1/projects/:projectId', async (req) => {
        const projectId = routeParam(req, 'projectId');
        const { view, snapshot } = snapshots.viewWithSnapshot(projectId);
        const detail: ProjectDetail & {
            collectedAt: string | null;
            snapshotSequence: number | null;
        } = {
            ...view,
            snapshot,
            auditPlans: schedules.list(view.project),
        };
        return detail;
    });

    app.post('/api/v1/projects/:projectId/audit-plans', async (req, reply) => {
        const auditPlan = schedules.createPlan(
            database.getProject(routeParam(req, 'projectId')),
            requestBody(req),
            requireActor(req),
            req.headers['idempotency-key'],
        );
        return reply.code(201).send({ auditPlan });
    });

    app.put('/api/v1/projects/:projectId/audit-plans/:planId', async (req) => ({
        auditPlan: schedules.updatePlan(
            database.getProject(routeParam(req, 'projectId')),
            routeParam(req, 'planId'),
            requestBody(req),
            requireActor(req),
        ),
    }));

    app.patch('/api/v1/projects/:projectId/audit-plans/:planId', async (req) => ({
        auditPlan: schedules.setPlanEnabled(
            database.getProject(routeParam(req, 'projectId')),
            routeParam(req, 'planId'),
            requestBody(req),
            requireActor(req),
        ),
    }));

    app.delete('/api/v1/projects/:projectId/audit-plans/:planId', async (req) => {
        schedules.deletePlan(
            database.getProject(routeParam(req, 'projectId')),
            routeParam(req, 'planId'),
        );
        return { deleted: true };
    });

    app.get('/api/v1/projects/:projectId/queue', async (req) => {
        const projectId = routeParam(req, 'projectId');
        const { view, snapshot } = snapshots.viewWithSnapshot(projectId);
        const me = (req as RequestContext).actor?.reviewIdentity ?? '';
        const owner = hasQueryKey(req.query, 'owner')
            ? (readQueryString(req.query, 'owner') ?? '')
            : me;
        const statuses = readQueryString(req.query, 'statuses');
        const resolution = readQueryString(req.query, 'resolution');
        const tag = readQueryString(req.query, 'tag');
        const dir = readQueryString(req.query, 'dir');
        const text = readQueryString(req.query, 'text');
        const createdAfter = readQueryString(req.query, 'createdAfter');
        const createdBefore = readQueryString(req.query, 'createdBefore');
        const { items, counts } = filterQueueItems(snapshot?.queue ?? [], {
            owner,
            ...(statuses ? { statuses } : {}),
            ...(resolution ? { resolution } : {}),
            ...(tag ? { tag } : {}),
            ...(dir ? { dir } : {}),
            ...(text ? { text } : {}),
            ...(createdAfter ? { createdAfter } : {}),
            ...(createdBefore ? { createdBefore } : {}),
        });
        return {
            ...view,
            items,
            counts,
            owner,
            me,
            currentBase: snapshot?.currentBase ?? null,
            errors: snapshot?.errors ?? [],
            ...(snapshot?.auditLease ? { auditLease: snapshot.auditLease } : {}),
        };
    });

    app.get('/api/v1/projects/:projectId/findings', async (req) => {
        const projectId = routeParam(req, 'projectId');
        const { view, snapshot } = snapshots.viewWithSnapshot(projectId);
        const scope = readQueryString(req.query, 'scope');
        const statuses = readQueryString(req.query, 'statuses');
        const paused = readQueryString(req.query, 'paused');
        const verification = readQueryString(req.query, 'verification');
        const resolution = readQueryString(req.query, 'resolution');
        const owner = readQueryString(req.query, 'owner');
        const text = readQueryString(req.query, 'text');
        const findingId = readQueryString(req.query, 'findingId');
        const items = filterFindingViews(snapshot?.findings ?? [], {
            ...(scope ? { scope } : {}),
            ...(statuses ? { statuses } : {}),
            ...(paused ? { paused } : {}),
            ...(verification ? { verification } : {}),
            ...(resolution ? { resolution } : {}),
            ...(owner ? { owner } : {}),
            ...(text ? { text } : {}),
            ...(findingId ? { findingId } : {}),
        });
        return { ...view, items };
    });

    app.get('/api/v1/projects/:projectId/audits', async (req) => {
        const projectId = routeParam(req, 'projectId');
        const { view, snapshot } = snapshots.viewWithSnapshot(projectId);
        return {
            ...view,
            audits: snapshot?.audits ?? [],
            errors: snapshot?.errors ?? [],
        };
    });

    app.get('/api/v1/workbench', async () => ({
        projects: database.listProjects().map((project) => {
            const { view, snapshot } = snapshots.viewWithSnapshot(project.projectId);
            return { ...view, snapshot };
        }),
    }));
}

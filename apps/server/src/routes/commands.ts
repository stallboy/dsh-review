import type { FastifyInstance } from 'fastify';
import { filterQueryParams, ProtocolError, textValue, type QueryKind } from '@dsh-review/protocol';
import { CentralError } from '../database.js';
import {
    mergeIdempotencyHeader,
    readQueryString,
    requestBody,
    requireActor,
    routeParam,
    type CentralRouteDeps,
} from '../middleware/auth.js';

const DETAIL_QUERY_KINDS: readonly QueryKind[] = [
    'candidate',
    'patch',
    'diff',
    'audit',
    'reviewers',
];

export function registerCommandRoutes(app: FastifyInstance, deps: CentralRouteDeps): void {
    const { commands, snapshots, debugLogQueries } = deps;

    app.get('/api/v1/tasks', async (req) => ({
        tasks: commands.list(readQueryString(req.query, 'projectId')),
    }));

    app.get('/api/v1/commands/:commandId', async (req) => ({
        command: commands.get(routeParam(req, 'commandId')),
    }));

    app.get('/api/v1/tasks/:commandId/logs', async (req) => {
        const sinceRaw = readQueryString(req.query, 'since');
        return commands.logs(
            routeParam(req, 'commandId'),
            sinceRaw === undefined ? 0 : Number(sinceRaw),
        );
    });

    app.get('/api/v1/tasks/:commandId/debug-logs', async (req, reply) => {
        const sinceRaw = readQueryString(req.query, 'since');
        const command = commands.get(routeParam(req, 'commandId'));
        const result = debugLogQueries.request(
            command,
            sinceRaw === undefined ? 0 : Number(sinceRaw),
        );
        return reply.status(result.status).send(result.body);
    });

    app.get('/api/v1/debug-log-queries/:queryId', async (req) =>
        debugLogQueries.status(routeParam(req, 'queryId')),
    );

    app.post('/api/v1/projects/:projectId/commands', async (req, reply) =>
        reply.status(202).send({
            command: commands.create(
                routeParam(req, 'projectId'),
                mergeIdempotencyHeader(req, requestBody(req)),
                requireActor(req),
            ),
        }),
    );

    app.post('/api/v1/test', async (req, reply) => {
        const raw = requestBody(req);
        if (Object.keys(raw).some((key) => !['projectId', 'idempotencyKey'].includes(key))) {
            throw new ProtocolError('bad_request', '无效协议字段：test');
        }
        const input = mergeIdempotencyHeader(req, raw);
        const command = commands.create(
            textValue(input.projectId, 'projectId'),
            {
                operation: 'audit-self-test',
                idempotencyKey: input.idempotencyKey,
                payload: {},
            },
            requireActor(req),
            true,
        );
        return reply.status(202).send({ command });
    });

    app.post('/api/v1/commands/:commandId/cancel', async (req) => ({
        command: commands.cancel(routeParam(req, 'commandId')),
    }));

    app.post('/api/v1/commands/:commandId/recover', async (req) => {
        const input = requestBody(req);
        if (
            'discardUnpublishedAudit' in input &&
            input.discardUnpublishedAudit !== undefined &&
            typeof input.discardUnpublishedAudit !== 'boolean'
        ) {
            throw new CentralError(422, 'bad_request', 'discardUnpublishedAudit 必须是布尔值');
        }
        return {
            command: commands.requestRecovery(
                routeParam(req, 'commandId'),
                input.confirmStopped,
                input.discardUnpublishedAudit === true,
            ),
        };
    });

    app.get('/api/v1/queries/:queryId', async (req) =>
        snapshots.queryStatus(routeParam(req, 'queryId')),
    );

    for (const kind of DETAIL_QUERY_KINDS) {
        app.get(`/api/v1/projects/:projectId/${kind}`, async (req, reply) => {
            const result = snapshots.query(
                routeParam(req, 'projectId'),
                kind,
                filterQueryParams(kind, req.query),
            );
            return reply.status(result.status).send(result.body);
        });
    }

    app.get('/api/v1/artifacts/:hash', async (req, reply) =>
        reply
            .type('application/octet-stream')
            .send(await snapshots.artifact(routeParam(req, 'hash'))),
    );
}

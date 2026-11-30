import { timingSafeEqual } from 'node:crypto';
import staticFiles from '@fastify/static';
import Fastify, { LogController } from 'fastify';
import { z } from 'zod';
import type { SnapshotSource } from './snapshot-source.ts';
import { runStateSchema } from './snapshot.ts';

declare const __WORKSPACE_BUILD_COMMIT__: string | null;
const buildCommit =
  typeof __WORKSPACE_BUILD_COMMIT__ === 'undefined' ? null : __WORKSPACE_BUILD_COMMIT__;

export const gatewayKeySchema = z.string().regex(/^[a-f0-9]{64}$/);
const viewerSchema = z.string().regex(/^[\x21-\x2b\x2d-\x7e]{1,200}$/);
export const viewersSchema = z.array(viewerSchema).min(1).max(100);
const pageSchema = z
  .object({
    offset: z.coerce.number().int().min(0).max(2000).default(0),
    snapshotId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    state: runStateSchema.optional(),
  })
  .strict();

export function createCloudApp(
  source: SnapshotSource,
  gatewayKey: string,
  viewers: string[],
  maxAgeMs = 900_000,
  webRoot?: string,
) {
  const secret = Buffer.from(gatewayKeySchema.parse(gatewayKey), 'hex');
  const allowed = new Set(viewersSchema.parse(viewers));
  const app = Fastify({
    requestTimeout: 10_000,
    connectionTimeout: 10_000,
    logger: true,
    logController: new LogController({ disableRequestLogging: true }),
  });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
    if (req.url === '/healthz' || req.url === '/readyz') return;
    const key = gatewayKeySchema.safeParse(req.headers['x-workspace-gateway-key']);
    const viewer = viewerSchema.safeParse(req.headers['x-workspace-user']);
    if (!key.success || !timingSafeEqual(Buffer.from(key.data, 'hex'), secret) || !viewer.success)
      return reply.code(401).send({ error: 'Authentication required' });
    if (!allowed.has(viewer.data))
      return reply.code(403).send({ error: 'Workspace access denied' });
  });
  if (webRoot) {
    app.register(staticFiles, {
      root: webRoot,
      serve: false,
    });
    app.get<{ Params: { file: string } }>('/pilot/assets/:file', async (req, reply) => {
      if (!/^[a-zA-Z0-9_-]+\.(?:js|css)$/.test(req.params.file))
        return reply.code(404).send({ error: 'Asset not found' });
      return reply.sendFile('assets/' + req.params.file, { cacheControl: false });
    });
    app.get('/', async (_req, reply) => {
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
      return reply.sendFile('index.html', { cacheControl: false });
    });
  }
  function getSnapshot() {
    const { current, reloadFailedAt } = source.get();
    const { projects, runsByProject, snapshotId, generatedAt, loadedAt } = current;
    const ageMs = Date.now() - Date.parse(generatedAt);
    const stale = ageMs > maxAgeMs || ageMs < -60_000;
    return { projects, runsByProject, snapshotId, generatedAt, loadedAt, stale, reloadFailedAt };
  }
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    if (getSnapshot().stale) return reply.code(503).send({ status: 'stale' });
    return { status: 'ready' };
  });
  app.get('/api/v1/status', async () => {
    const { snapshotId, generatedAt, loadedAt, stale, reloadFailedAt } = getSnapshot();
    return {
      buildCommit,
      generatedAt,
      loadedAt,
      snapshotId,
      stale,
      reloadFailedAt,
      mode: 'read-only',
    };
  });
  app.get('/api/v1/projects', async () => {
    const { generatedAt, snapshotId, stale, reloadFailedAt, projects } = getSnapshot();
    return { generatedAt, snapshotId, stale, reloadFailedAt, projects };
  });
  app.get('/api/v1/projects/:id/runs', async (req, reply) => {
    const id = z.object({ id: z.uuid() }).safeParse(req.params);
    const page = pageSchema.safeParse(req.query);
    if (!id.success || !page.success)
      return reply.code(400).send({ error: 'Invalid project or page' });
    const { generatedAt, snapshotId, stale, runsByProject } = getSnapshot();
    const { offset, limit, snapshotId: expected, state } = page.data;
    if (expected && expected !== snapshotId)
      return reply.code(409).send({ error: 'Snapshot changed; restart pagination' });
    const projectRuns = runsByProject.get(id.data.id);
    if (!projectRuns) return reply.code(404).send({ error: 'Project not found' });
    const runs = state ? projectRuns.filter((run) => run.state === state) : projectRuns;
    const next = offset + limit;
    return {
      generatedAt,
      snapshotId,
      stale,
      runs: runs.slice(offset, next),
      total: runs.length,
      nextOffset: next < runs.length ? next : null,
    };
  });
  return app;
}

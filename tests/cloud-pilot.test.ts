import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCloudApp } from '../apps/cloud/src/app.ts';
import { snapshotView } from '../apps/cloud/src/snapshot-source.ts';
import { snapshotSchema } from '../apps/cloud/src/snapshot.ts';

test('cloud pilot authenticates gateway and viewer, limits export scope and never serves local execution routes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-cloud-pilot-'));
  const file = join(root, 'workspace.db');
  const db = new DatabaseSync(file);
  const selected = randomUUID(),
    privateProject = randomUUID();
  const secret = 'a'.repeat(64);
  const viewer = { 'x-workspace-gateway-key': secret, 'x-workspace-user': 'viewer-1' };
  try {
    const schema = 'id TEXT PRIMARY KEY, body TEXT NOT NULL';
    db.exec(
      `PRAGMA journal_mode=WAL; CREATE TABLE projects(${schema}); CREATE TABLE runs(${schema});`,
    );
    const insertProject = db.prepare('INSERT INTO projects VALUES (?,?)');
    for (const [id, name] of [
      [selected, 'Demo'],
      [privateProject, 'Private'],
    ])
      insertProject.run(
        id,
        JSON.stringify({
          id,
          name,
          archived: false,
          repoPath: '/private/repository',
          context: 'private context',
        }),
      );
    const insertRun = db.prepare('INSERT INTO runs VALUES (?,?)');
    for (const [projectId, state] of [
      [selected, 'completed'],
      [selected, 'failed'],
      [privateProject, 'failed'],
    ]) {
      const id = randomUUID();
      insertRun.run(
        id,
        JSON.stringify({
          id,
          projectId,
          createdAt: '2026-11-26T00:00:00.000Z',
          state,
          prompt: 'private prompt',
          nodeId: 'private-worker',
        }),
      );
    }
    const exported = execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/export-cloud-snapshot.ts', file, selected],
      { encoding: 'utf8' },
    );
    assert.doesNotMatch(exported, /private|repoPath|context|prompt|nodeId/i);
    assert.equal(db.prepare('SELECT count(*) AS n FROM projects').get()?.n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get()?.n, 3);
    const snapshot = snapshotSchema.parse(JSON.parse(exported));
    const current = snapshotView(snapshot);
    const app = createCloudApp({ get: () => ({ current, reloadFailedAt: null }) }, secret, [
      'viewer-1',
    ]);
    try {
      assert.equal((await app.inject('/healthz')).statusCode, 200);
      assert.equal((await app.inject('/readyz')).statusCode, 200);
      assert.equal((await app.inject('/api/v1/projects')).statusCode, 401);
      assert.equal(
        (
          await app.inject({
            url: '/api/v1/projects',
            headers: { 'x-workspace-user': 'viewer-1' },
          })
        ).statusCode,
        401,
      );
      assert.equal(
        (
          await app.inject({
            url: '/api/v1/projects',
            headers: { ...viewer, 'x-workspace-user': 'outside-team' },
          })
        ).statusCode,
        403,
      );
      const projects = await app.inject({ url: '/api/v1/projects', headers: viewer });
      assert.deepEqual(projects.json().projects, [{ id: selected, name: 'Demo', archived: false }]);
      const base = '/api/v1/projects/' + selected + '/runs';
      const first = (await app.inject({ url: base + '?limit=1', headers: viewer })).json();
      const next = (await app.inject({ url: base + '?limit=1&offset=1', headers: viewer })).json();
      assert.equal(first.nextOffset, 1);
      assert.equal(first.total, 2);
      assert.equal(next.nextOffset, null);
      assert.notEqual(first.runs[0].id, next.runs[0].id);
      const filtered = await app.inject({ url: base + '?state=failed&limit=1', headers: viewer });
      assert.equal(filtered.statusCode, 200);
      const summary = filtered.json();
      assert.equal(summary.total, 1);
      assert.equal(summary.nextOffset, null);
      assert.deepEqual(
        summary.runs.map((run: { state: string }) => run.state),
        ['failed'],
      );
      assert.equal(
        (await app.inject({ url: base + '?state=missing', headers: viewer })).statusCode,
        400,
      );
      assert.equal(
        (await app.inject({ url: base + '?limit=101', headers: viewer })).statusCode,
        400,
      );
      assert.equal(
        (
          await app.inject({
            url: '/api/v1/projects/' + privateProject + '/runs',
            headers: viewer,
          })
        ).statusCode,
        404,
      );
      for (const [method, url] of [
        ['GET', '/api/bootstrap'],
        ['GET', '/api/local-folders'],
        ['GET', '/api/monitor/overview'],
        ['POST', '/api/scheduler/tick'],
        ['POST', base],
      ] as const)
        assert.equal((await app.inject({ method, url, headers: viewer })).statusCode, 404);
    } finally {
      await app.close();
    }
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

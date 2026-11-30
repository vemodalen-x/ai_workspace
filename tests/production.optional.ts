import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, access, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

test('compiled production server serves Web/API and releases its lock on shutdown', async () => {
  const data = await mkdtemp(join(tmpdir(), 'agent-workspace-production-'));
  const codex = join(data, 'codex');
  const claude = join(data, 'claude');
  await mkdir(join(codex, 'sessions'), { recursive: true });
  await mkdir(claude);
  await writeFile(
    join(codex, 'sessions', 'rollout-fixture.jsonl'),
    [
      {
        type: 'session_meta',
        payload: { id: 'fixture-monitor-production', cwd: data, source: 'cli' },
      },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Production Monitor fixture' }],
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n',
  );
  const child = spawn(process.execPath, [resolve('dist/server/src/index.js')], {
    env: {
      ...process.env,
      WORKSPACE_DATA_DIR: data,
      CODEX_HOME: codex,
      CLAUDE_CONFIG_DIR: claude,
      API_PORT: '4398',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const closed = once(child, 'exit');
  try {
    await new Promise<void>((ready, reject) => {
      const timer = setTimeout(() => reject(new Error(`Startup timeout: ${stderr}`)), 10000);
      child.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('http://127.0.0.1:4398')) {
          clearTimeout(timer);
          ready();
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code) reject(new Error(stderr));
      });
    });
    const web = await fetch('http://127.0.0.1:4398');
    assert.equal(web.status, 200);
    assert.match(await web.text(), /AI Agent Workspace/);
    const { token, buildCommit } = (await (
      await fetch('http://127.0.0.1:4398/api/bootstrap')
    ).json()) as {
      token: string;
      buildCommit: string | null;
    };
    const state = await fetch('http://127.0.0.1:4398/api/snapshot', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(state.status, 200);
    assert.ok(((await state.json()) as { nodes: unknown[] }).nodes.length > 0);
    const monitor = await fetch('http://127.0.0.1:4398/api/monitor/overview', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(monitor.status, 200);
    const { sessions } = (await monitor.json()) as { sessions: { title: string }[] };
    assert.ok(sessions.some((session) => session.title === 'Production Monitor fixture'));
    let expected = process.env.WORKSPACE_BUILD_COMMIT ?? null;
    if (!expected) {
      const git = (args: string[]) =>
        execFileSync('git', args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      try {
        if (!git(['status', '--porcelain'])) expected = git(['rev-parse', 'HEAD']);
      } catch {
        // Source archives can build without Git metadata.
      }
    }
    assert.equal(buildCommit, expected);
    execFileSync(
      process.execPath,
      [resolve('scripts/service-health.mjs'), ...(expected ? ['--expect-commit', expected] : [])],
      {
        env: { ...process.env, API_PORT: '4398' },
        timeout: 10_000,
      },
    );
  } finally {
    child.kill('SIGTERM');
    await closed;
    await assert.rejects(access(join(data, 'server.lock')));
    await rm(data, { recursive: true, force: true });
  }
  assert.equal(child.exitCode, 0, stderr);
});

test('compiled cloud pilot hot reloads snapshots and reports stale or invalid replacements', async () => {
  const data = await mkdtemp(join(tmpdir(), 'workspace-cloud-production-'));
  const snapshot = join(data, 'snapshot.json');
  const secretFile = join(data, 'gateway.key');
  const gatewayKey = randomBytes(32).toString('hex');
  const project = { id: randomUUID(), name: 'Pilot project', archived: false };
  async function publish(text: string) {
    await writeFile(snapshot + '.pending', text);
    await rename(snapshot + '.pending', snapshot);
  }
  function payload(name: string, generatedAt = new Date().toISOString()) {
    return JSON.stringify({
      schemaVersion: 1,
      generatedAt,
      projects: [{ ...project, name }],
      runs: [],
    });
  }
  await publish(payload(project.name));
  await writeFile(secretFile, gatewayKey, { mode: 0o600 });
  const child = spawn(process.execPath, [resolve('dist/cloud/src/index.js')], {
    env: {
      ...process.env,
      WORKSPACE_CLOUD_SNAPSHOT: snapshot,
      WORKSPACE_CLOUD_GATEWAY_KEY_FILE: secretFile,
      WORKSPACE_CLOUD_VIEWERS: JSON.stringify(['viewer']),
      WORKSPACE_CLOUD_PORT: '0',
      WORKSPACE_CLOUD_RELOAD_MS: '250',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, 'exit');
  try {
    const url = await new Promise<string>((ready, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Cloud pilot did not start: ' + stderr)),
        10_000,
      );
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error(stderr));
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      lines.on('line', (line) => {
        const addr = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1];
        if (addr) {
          clearTimeout(timer);
          ready(addr);
        }
      });
    });
    assert.equal((await fetch(url + '/readyz')).status, 200);
    assert.equal((await fetch(url + '/api/v1/projects')).status, 401);
    assert.equal((await fetch(url + '/')).status, 401);
    const headers = { 'X-Workspace-Gateway-Key': gatewayKey, 'X-Workspace-User': 'viewer' };
    const response = await fetch(url + '/api/v1/projects', { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(((await response.json()) as { projects: unknown[] }).projects, [project]);
    assert.equal((await fetch(url + '/api/bootstrap', { headers })).status, 404);
    const pageResponse = await fetch(url + '/', { headers });
    assert.equal(pageResponse.status, 200);
    assert.match(pageResponse.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    const html = await pageResponse.text();
    const asset = html.match(/src="(\/pilot\/assets\/[^"]+)"/)?.[1];
    assert.ok(asset);
    assert.equal((await fetch(url + asset)).status, 401);
    const javascript = await fetch(url + asset, { headers });
    assert.equal(javascript.status, 200);
    assert.match(javascript.headers.get('content-type') ?? '', /javascript/);
    assert.doesNotMatch(await javascript.text(), new RegExp(gatewayKey));

    async function status() {
      const response = await fetch(url + '/api/v1/status', { headers });
      assert.equal(response.status, 200);
      return response.json() as Promise<{
        snapshotId: string;
        stale: boolean;
        reloadFailedAt: string | null;
      }>;
    }
    async function waitFor(check: (value: Awaited<ReturnType<typeof status>>) => boolean) {
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        const value = await status();
        if (check(value)) return value;
        await delay(100);
      }
      assert.fail('Snapshot did not reach the expected state');
    }
    const original = await status();
    await publish('{broken');
    const degraded = await waitFor((value) => value.reloadFailedAt !== null);
    assert.equal(degraded.snapshotId, original.snapshotId);
    assert.equal((await fetch(url + '/readyz')).status, 200);
    await publish(payload('Updated project'));
    const updated = await waitFor((value) => value.snapshotId !== original.snapshotId);
    assert.equal(updated.reloadFailedAt, null);
    const projects = await fetch(url + '/api/v1/projects', { headers });
    assert.deepEqual(((await projects.json()) as { projects: unknown[] }).projects, [
      { ...project, name: 'Updated project' },
    ]);
    assert.equal(
      (
        await fetch(
          url +
            '/api/v1/projects/' +
            project.id +
            '/runs?offset=1&snapshotId=' +
            original.snapshotId,
          { headers },
        )
      ).status,
      409,
    );
    await publish(payload('Older project', '2020-01-01T00:00:00.000Z'));
    await waitFor((value) => value.stale);
    assert.equal((await fetch(url + '/readyz')).status, 503);
    assert.equal((await fetch(url + '/healthz')).status, 200);
    const stale = await fetch(url + '/api/v1/projects', { headers });
    assert.equal(((await stale.json()) as { stale: boolean }).stale, true);
    if (process.env.WORKSPACE_CLOUD_BROWSER_TEST === '1') {
      const { chromium, expect } = await import('@playwright/test');
      const browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH,
      });
      try {
        const page = await browser.newPage({
          extraHTTPHeaders: headers,
          locale: 'en-US',
          viewport: { width: 390, height: 844 },
        });
        const failures: string[] = [];
        page.on('pageerror', (error) => failures.push(error.message));
        await page.goto(url);
        await expect(page.getByRole('heading', { name: 'Cloud overview' })).toBeVisible();
        await expect(page.getByText('This snapshot is stale.')).toBeVisible();
        const second = { id: randomUUID(), name: 'Empty project', archived: false };
        const browserSnapshot = {
          schemaVersion: 1,
          generatedAt: new Date().toISOString(),
          projects: [{ ...project, name: 'Updated <project>' }, second],
          runs: Array.from({ length: 26 }, (_, index) => ({
            id: randomUUID(),
            projectId: project.id,
            state: index === 0 ? 'failed' : 'completed',
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
          })),
        };
        await publish(JSON.stringify(browserSnapshot));
        const browserVersion = await waitFor((value) => !value.stale);
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Updated <project>' })).toBeVisible();
        await expect(page.getByRole('row')).toHaveCount(26);
        await expect(page.getByText(browserSnapshot.runs[25]!.id, { exact: true })).toBeVisible();
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        const nextPage = page.getByRole('button', { name: 'Next page' });
        await nextPage.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByText('Page 2 of 2')).toBeVisible();
        await expect(nextPage).toBeFocused();
        await expect(nextPage).toBeDisabled();
        await expect(page.getByRole('row')).toHaveCount(2);
        const filter = page.getByRole('combobox', { name: 'Filter by run status' });
        await filter.selectOption('failed');
        await expect(page.getByText('Showing 1–1 of 1 runs')).toBeVisible();
        await expect(page.getByRole('row')).toHaveCount(2);
        await filter.selectOption('queued');
        await expect(page.getByText('No runs match this status.')).toBeVisible();
        await filter.selectOption('');
        await expect(page.getByText('Page 1 of 2')).toBeVisible();

        await page.route(
          /\/runs\?.*\boffset=25\b/,
          async (route) => {
            await publish(
              JSON.stringify({
                ...browserSnapshot,
                projects: [{ ...project, name: 'New snapshot' }, second],
              }),
            );
            await waitFor((value) => value.snapshotId !== browserVersion.snapshotId);
            await route.continue();
          },
          { times: 1 },
        );
        const conflict = page.waitForResponse(
          (response) => response.status() === 409 && response.url().includes('/runs?'),
        );
        await nextPage.click();
        await conflict;
        await expect(page.getByRole('button', { name: 'New snapshot' })).toBeVisible();
        await expect(page.getByText('Page 1 of 2')).toBeVisible();
        const projectsApi = '**/api/v1/projects';
        await page.route(projectsApi, (route) => route.fulfill({ status: 503 }));
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await expect(
          page.getByText('Could not refresh projects. Showing the last available data.'),
        ).toBeVisible();
        await expect(page.getByRole('row')).toHaveCount(26);
        await page.unroute(projectsApi);
        await page.route(projectsApi, (route) => route.fulfill({ status: 403 }));
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await expect(
          page.getByText('Your account does not have access to this Workspace.'),
        ).toBeVisible();
        await expect(page.getByRole('table')).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'Projects' })).toHaveCount(0);
        await page.unroute(projectsApi);
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await page.getByRole('combobox', { name: 'Language / 语言' }).selectOption('zh');
        await expect(page.getByRole('heading', { name: '云端概览' })).toBeVisible();
        await expect(page.getByRole('combobox', { name: '按运行状态筛选' })).toBeVisible();
        await expect(page.getByRole('row')).toHaveCount(26);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        await page.getByRole('button', { name: 'Empty project' }).click();
        await expect(page.getByText('此快照没有运行记录。')).toBeVisible();
        await publish('{broken again');
        await waitFor((value) => value.reloadFailedAt !== null);
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        await expect(page.getByText('快照更新失败，正在显示上一份可用数据。')).toBeVisible();
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    }
  } finally {
    lines.close();
    child.kill('SIGTERM');
    await closed;
    await rm(data, { recursive: true, force: true });
  }
  assert.equal(child.exitCode, 0, stderr);
});

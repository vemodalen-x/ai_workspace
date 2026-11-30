import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { maxSnapshotBytes, snapshotSchema, type PilotSnapshot } from './snapshot.ts';

type Run = PilotSnapshot['runs'][number];
export interface SnapshotView {
  snapshotId: string;
  generatedAt: string;
  loadedAt: string;
  projects: PilotSnapshot['projects'];
  runsByProject: ReadonlyMap<string, readonly Run[]>;
}

export function snapshotView(snapshot: PilotSnapshot, loadedAt = new Date()): SnapshotView {
  const { generatedAt, projects, runs } = snapshotSchema.parse(snapshot);
  const runsByProject = new Map<string, Run[]>(projects.map(({ id }) => [id, []]));
  for (const run of runs) runsByProject.get(run.projectId)!.push(run);
  for (const group of runsByProject.values()) {
    group.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }
  return {
    snapshotId: createHash('sha256')
      .update(JSON.stringify({ generatedAt, projects, runs }))
      .digest('hex'),
    generatedAt,
    loadedAt: loadedAt.toISOString(),
    projects,
    runsByProject,
  };
}

const fileVersion = ({ dev, ino, size, mtimeMs, ctimeMs }: Stats) =>
  [dev, ino, size, mtimeMs, ctimeMs].join(':');

async function readSnapshot(path: string, expected: string): Promise<PilotSnapshot> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxSnapshotBytes || fileVersion(info) !== expected)
      throw new Error('Invalid or replaced snapshot file');
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size || fileVersion(await stat(path)) !== expected)
      throw new Error('Snapshot changed while reading');
    return JSON.parse(buffer.subarray(0, offset).toString('utf8')) as PilotSnapshot;
  } finally {
    await file.close();
  }
}

export async function createSnapshotSource(path: string) {
  let version = fileVersion(await stat(path));
  let current = snapshotView(await readSnapshot(path, version));
  let reloadFailedAt: string | null = null;
  let pending: Promise<void> | undefined;

  async function load() {
    try {
      const info = await stat(path);
      const nextVersion = fileVersion(info);
      if (nextVersion !== version) {
        current = snapshotView(await readSnapshot(path, nextVersion));
        version = nextVersion;
      }
      reloadFailedAt = null;
    } catch {
      reloadFailedAt ??= new Date().toISOString();
    }
  }

  return {
    get: () => ({ current, reloadFailedAt }),
    refresh: () => {
      pending ??= load().finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}

export type SnapshotSource = Pick<Awaited<ReturnType<typeof createSnapshotSource>>, 'get'>;

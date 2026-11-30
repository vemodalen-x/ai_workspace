import { DatabaseSync } from 'node:sqlite';
import { maxProjects, maxRunsPerProject, snapshotSchema } from '../apps/cloud/src/snapshot.ts';
import { z } from 'zod';

const [path, ...args] = process.argv.slice(2);
try {
  if (!path) throw new Error('Usage: export-cloud-snapshot.ts <workspace.db> <project-id> [...]');
  const ids = z
    .array(z.uuid())
    .min(1)
    .max(maxProjects)
    .parse([...new Set(args)]);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
  try {
    db.exec('BEGIN');
    const projectQuery = db.prepare(
      "SELECT body FROM projects WHERE id = ? AND json_extract(body, '$.removedAt') IS NULL",
    );
    const runQuery = db.prepare(
      "SELECT body FROM runs WHERE json_extract(body, '$.projectId') = ? ORDER BY json_extract(body, '$.createdAt') DESC, id DESC LIMIT ?",
    );
    const projects = ids.map((id) => {
      const row = projectQuery.get(id);
      if (!row) throw new Error('A requested project is missing or removed');
      return JSON.parse(String(row.body));
    });
    const runs = ids.flatMap((id) =>
      runQuery.all(id, maxRunsPerProject).map((row) => JSON.parse(String(row.body))),
    );
    db.exec('COMMIT');
    // The schema projects only the cloud API fields. Local paths, prompts and credentials are omitted.
    const snapshot = snapshotSchema.parse({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      projects,
      runs,
    });
    process.stdout.write(JSON.stringify(snapshot) + '\n');
  } finally {
    db.close();
  }
} catch (error) {
  console.error(
    error instanceof z.ZodError
      ? 'Invalid project selection or snapshot records'
      : (error as Error).message,
  );
  process.exitCode = 1;
}

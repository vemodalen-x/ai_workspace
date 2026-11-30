import { z } from 'zod';
import { runStates } from '../../../packages/shared/run-state.ts';

export const runStateSchema = z.enum(runStates);

export const maxSnapshotBytes = 2 * 1024 * 1024;
export const maxProjects = 20;
export const maxRunsPerProject = 100;

const project = z.object({
  id: z.uuid(),
  name: z.string().min(1).max(100),
  archived: z.boolean(),
});
const run = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  state: runStateSchema,
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  endedAt: z.iso.datetime().optional(),
});
export const snapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: z.iso.datetime(),
    projects: z.array(project).min(1).max(maxProjects),
    runs: z.array(run).max(maxProjects * maxRunsPerProject),
  })
  .superRefine(({ projects, runs }, ctx) => {
    const ids = new Set(projects.map(({ id }) => id));
    if (ids.size !== projects.length || new Set(runs.map(({ id }) => id)).size !== runs.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate snapshot IDs' });
    const counts = new Map<string, number>();
    for (const { projectId } of runs) {
      const count = (counts.get(projectId) ?? 0) + 1;
      counts.set(projectId, count);
      if (!ids.has(projectId) || count > maxRunsPerProject) {
        ctx.addIssue({ code: 'custom', message: 'Invalid snapshot run scope' });
        break;
      }
    }
  });
export type PilotSnapshot = z.infer<typeof snapshotSchema>;

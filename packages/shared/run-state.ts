export const runStates = [
  'queued',
  'starting',
  'running',
  'completed',
  'failed',
  'cancelled',
  'paused',
  'orphaned',
] as const;
export type RunState = (typeof runStates)[number];

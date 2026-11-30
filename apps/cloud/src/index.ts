import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createCloudApp, viewersSchema } from './app.ts';
import { createSnapshotSource } from './snapshot-source.ts';

const config = z.object({
  WORKSPACE_CLOUD_SNAPSHOT: z.string().min(1),
  WORKSPACE_CLOUD_GATEWAY_KEY_FILE: z.string().min(1),
  WORKSPACE_CLOUD_VIEWERS: z.string().min(1),
  WORKSPACE_CLOUD_RELOAD_MS: z.coerce.number().int().min(250).max(60_000).default(5000),
  WORKSPACE_CLOUD_MAX_AGE_SEC: z.coerce.number().int().min(1).max(86_400).default(900),
  WORKSPACE_CLOUD_PORT: z.coerce.number().int().min(0).max(65535).default(4311),
});

async function start() {
  const options = config.parse(process.env);
  const web = new URL('../../cloud-web/', import.meta.url);
  const [index, assets] = await Promise.all([
    stat(new URL('index.html', web)),
    stat(new URL('assets/', web)),
  ]).catch(() => [null, null]);
  if (!index?.isFile() || !assets?.isDirectory()) {
    console.error('Cloud dashboard build is missing. Run npm run build and deploy dist/cloud-web.');
    process.exitCode = 1;
    return;
  }
  const source = await createSnapshotSource(options.WORKSPACE_CLOUD_SNAPSHOT);
  const gatewayKey = (await readFile(options.WORKSPACE_CLOUD_GATEWAY_KEY_FILE, 'utf8')).trim();
  const viewers = viewersSchema.parse(JSON.parse(options.WORKSPACE_CLOUD_VIEWERS));
  const app = createCloudApp(
    source,
    gatewayKey,
    viewers,
    options.WORKSPACE_CLOUD_MAX_AGE_SEC * 1000,
    fileURLToPath(web),
  );
  const timer = setInterval(() => void source.refresh(), options.WORKSPACE_CLOUD_RELOAD_MS);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
  });
  await app.listen({ host: '127.0.0.1', port: options.WORKSPACE_CLOUD_PORT });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void app.close());
}

start().catch(() => {
  console.error('Cloud pilot could not start. Check configuration, snapshot and listener.');
  process.exitCode = 1;
});

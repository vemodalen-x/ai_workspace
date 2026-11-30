import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: resolve('apps/cloud/web'),
  base: '/pilot/',
  plugins: [react()],
  build: {
    outDir: resolve('dist/cloud-web'),
    emptyOutDir: true,
    license: { fileName: 'third-party-licenses.md' },
  },
});

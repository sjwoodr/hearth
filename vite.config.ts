import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The release (package.json's version, bumped with each release note in CHANGELOG.md), shown beside the build.
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  root: 'client',
  plugins: [react()],
  // The build this page is (sha-<short> from CI, `dev` locally), compared with the server's X-Hearth-Version.
  define: { __HEARTH_VERSION__: JSON.stringify(process.env.HEARTH_VERSION || 'dev'), __HEARTH_RELEASE__: JSON.stringify(version) },
  build: { outDir: '../dist/client', emptyOutDir: true },
  // host: true listens on the LAN too, so other devices can reach the dev server;
  // the backend stays on 127.0.0.1 behind this proxy. '.local' admits any mDNS
  // name (Vite blocks unknown Host headers; IPs pass anyway). Public DNS never
  // resolves .local, so this does not reopen DNS rebinding.
  server: {
    host: true,
    // Fixed and strict: another project's Vite owns 5173 on this machine, and a silent
    // fallback to 5174 would make the URL depend on which started first.
    port: 5180,
    strictPort: true,
    allowedHosts: ['.local'],
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
});

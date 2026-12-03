import { defineConfig } from 'vite';

// The app itself. The service worker and the game shim are built separately
// by scripts/build-extras.mjs, because they must be single classic scripts.
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
  worker: {
    format: 'es',
  },
  server: {
    port: 5173,
  },
});

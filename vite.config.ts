import { defineConfig } from 'vite';

// The app itself. The service worker and the game shim are built separately
// by scripts/build-extras.mjs, because they must be single classic scripts.
export default defineConfig(({ command }) => ({
  define: {
    // The test hooks in src/app/library.ts: in "npm run dev", or a copy built
    // for testing with VITE_DEV_TOOLS=1. False in a normal build, which then
    // leaves their code out altogether.
    __DEV_TOOLS__: JSON.stringify(command === 'serve' || process.env.VITE_DEV_TOOLS === '1'),
  },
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
}));

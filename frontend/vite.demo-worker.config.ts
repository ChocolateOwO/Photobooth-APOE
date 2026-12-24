import { defineConfig } from 'vite'

// The demo's service worker: one plain script beside index.html (run after the demo's own build).
export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'build',
    emptyOutDir: false,
    lib: { entry: 'src/demo/worker.ts', formats: ['iife'], name: 'demo', fileName: () => 'demo-worker.js' },
  },
})

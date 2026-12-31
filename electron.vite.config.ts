import { resolve } from 'path'
import { tmpdir } from 'os'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Keep vite dep cache outside Dropbox to avoid EBUSY lock conflicts
const viteCacheDir = resolve(tmpdir(), 'presskit-vite-cache')

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['electron-store'] })],
    build: {
      rollupOptions: {
        external: ['sharp', 'better-sqlite3', 'chokidar'],
        /* 🔴 THE CABLE THREAD IS ITS OWN ENTRY, not a chunk of the main bundle. `new Worker(path)`
           needs a real file on disk beside index.js, and without a named input here it would be
           inlined into the main bundle and the path would resolve to nothing — at send time, on a
           machine with a blade in it, rather than at build time. */
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'skycut-cable-worker': resolve(__dirname, 'src/main/skycut-cable-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    cacheDir: viteCacheDir,
    resolve: {
      alias: {
        '@': resolve('src/renderer/src')
      }
    },
    plugins: [react(), tailwindcss()]
  }
})

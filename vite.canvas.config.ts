// Builds the Copilot canvas port of TRACE into out/canvas:
//   vite build -c vite.canvas.config.ts --mode web     → out/canvas/web     (the renderer, served to the canvas iframe)
//   vite build -c vite.canvas.config.ts --mode server  → out/canvas/server  (the loopback server and its two workers)
// The Electron build (electron.vite.config.ts) is separate and unchanged.
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const alias = {
  '@core': resolve('src/core'),
  '@demo': resolve('src/demo')
}

// The same policy as the desktop renderer, except that the page may call its own origin: the loopback server.
function contentSecurityPolicy(): Plugin {
  const directives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ]
  return {
    name: 'trace-canvas-csp',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => html.replace('__TRACE_CSP__', directives.join('; '))
    }
  }
}

export default defineConfig(({ mode }) => {
  if (mode === 'server') {
    return {
      resolve: { alias },
      build: {
        ssr: true,
        target: 'node22',
        outDir: 'out/canvas/server',
        emptyOutDir: true,
        minify: false,
        rollupOptions: {
          input: {
            index: resolve('src/canvas/server/index.ts'),
            parseWorker: resolve('src/main/parseWorker.ts'),
            analysisWorker: resolve('src/main/analysisWorker.ts')
          },
          output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' }
        }
      }
    }
  }
  return {
    root: 'src/canvas/web',
    base: './',
    resolve: { alias },
    plugins: [react(), contentSecurityPolicy()],
    build: {
      outDir: resolve('out/canvas/web'),
      emptyOutDir: true,
      rollupOptions: { input: resolve('src/canvas/web/index.html') }
    }
  }
})

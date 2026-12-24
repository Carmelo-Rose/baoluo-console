import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

const target = process.env.BAOLUO_API || 'http://127.0.0.1:18191'
const builtOutDir = path.resolve(import.meta.dirname, '../console/web/react')

function previewRootIndex(): Plugin {
  return {
    name: 'preview-root-index',
    configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === '/' || req.url === '/index.html') {
          req.url = '/static/react/'
        }
        next()
      })
    },
  }
}

export default defineConfig(({ command, isPreview }) => {
  // Production build and `vite preview` share /static/react/ + console/web/react.
  // Local `vite` dev stays at /.
  const built = command === 'build' || !!isPreview
  const proxy = {
    '/api': target,
    '/ws': { target, ws: true },
    // Dev still proxies other console static files. Preview serves the React build itself.
    ...(built ? {} : { '/static': target }),
  }
  return {
    base: built ? '/static/react/' : '/',
    optimizeDeps: { include: ['react-is', 'recharts'] },
    plugins: [react(), tailwindcss(), previewRootIndex()],
    resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
    build: {
      outDir: built ? builtOutDir : 'dist',
      emptyOutDir: true,
    },
    server: {
      host: '127.0.0.1',
      port: 5186,
      strictPort: true,
      proxy,
      fs: {
        allow: [
          import.meta.dirname,
          path.resolve(import.meta.dirname, '../frontend/src'),
        ],
      },
    },
    preview: { host: '127.0.0.1', port: 4186, proxy },
  }
})

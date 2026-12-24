import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

const target = process.env.BAOLUO_API || 'http://127.0.0.1:18191'
const proxy = { '/api': target, '/static': target, '/ws': { target, ws: true } }
export default defineConfig(({ command }) => ({
  // Production assets are served from /static/react/. Local dev/preview stay at /.
  base: command === 'build' ? '/static/react/' : '/',
  optimizeDeps: { include: ['react-is', 'recharts'] },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  build: {
    outDir:
      command === 'build'
        ? path.resolve(import.meta.dirname, '../console/web/react')
        : 'dist',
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
}))

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

const target = process.env.BAOLUO_API || 'http://127.0.0.1:18191'
const proxy = { '/api': target, '/static': target, '/ws': { target, ws: true } }
export default defineConfig({
  base: './',
  optimizeDeps: { include: ['react-is', 'recharts'] },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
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
})

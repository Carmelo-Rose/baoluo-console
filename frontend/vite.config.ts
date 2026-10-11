import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  base: '/static/arco/',
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:18090', changeOrigin: false },
      '/ws': { target: 'ws://127.0.0.1:18090', ws: true },
    },
  },
  build: { outDir: '../console/web/arco', emptyOutDir: true },
});

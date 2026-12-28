import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    rollupOptions: {
      output: {
        // 依赖很少变化，单独分包后升级版本只需重新下载业务代码。
        manualChunks: id => id.includes('/node_modules/@xterm/') ? 'xterm' : id.includes('/node_modules/') ? 'vendor' : undefined,
      },
    },
  },
});

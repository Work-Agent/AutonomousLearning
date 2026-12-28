import { defineConfig } from 'vite';
import { resolve } from 'node:path';

/**
 * 页面构建：入口在 src/page/index.html，产物落在 dist/page/。
 * 资源与 HTML 同目录（base './'），满足宿主页面目录边界。
 */
export default defineConfig({
  root: resolve(import.meta.dirname, 'src/page'),
  base: './',
  build: {
    outDir: resolve(import.meta.dirname, 'dist/page'),
    emptyOutDir: true,
    target: 'chrome140',
    rolldownOptions: {
      input: {
        page: resolve(import.meta.dirname, 'src/page/index.html'),
      },
    },
  },
});

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Builds a 100% self-contained single-file kaal-z.html (both in dist/kaal-z.html
      // and root /kaal-z.html) using classic <script> (IIFE, zero ES modules, zero CDN)
      // so users can double-click kaal-z.html directly on file:// in any folder path.
      {
        name: 'build-standalone-html-and-assets',
        apply: 'build',
        async closeBundle(error?: Error): Promise<void> {
          if (error) {
            return;
          }
          const rootDir = import.meta.dirname;
          const distDir = path.resolve(rootDir, 'dist');
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }

          const distHtmlPath = path.join(distDir, 'index.html');
          const assetsDir = path.join(distDir, 'assets');
          if (!fs.existsSync(distHtmlPath) || !fs.existsSync(assetsDir)) {
            return;
          }

          let html = fs.readFileSync(distHtmlPath, 'utf8');
          const assetFiles = fs.readdirSync(assetsDir);
          const cssFiles = assetFiles.filter((f) => f.endsWith('.css'));

          const inlineCss = cssFiles
            .map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8'))
            .join('\n');

          const bundleResult = await esbuild.build({
            entryPoints: [path.join(rootDir, 'src/main.tsx')],
            bundle: true,
            format: 'iife',
            platform: 'browser',
            target: ['es2020'],
            minify: true,
            write: false,
            define: {
              'process.env.NODE_ENV': '"production"',
            },
            plugins: [
              {
                name: 'ignore-css-in-iife',
                setup(build) {
                  build.onLoad({filter: /\.css$/}, () => ({contents: '', loader: 'js'}));
                },
              },
            ],
          });

          const inlineJs = (bundleResult.outputFiles?.[0]?.text ?? '')
            .replace(/<\/script/gi, '<\\/script');

          // Remove external Vite asset tags, Google Fonts CDN links, & file:// redirect inside standalone HTML
          html = html.replace(/<script type="module"[^>]*src="\/assets\/[^"]+"[^>]*><\/script>/gi, '');
          html = html.replace(/<link rel="stylesheet"[^>]*href="\/assets\/[^"]+"[^>]*>/gi, '');
          html = html.replace(/<link[^>]*href="https:\/\/fonts\.[^"]+"[^>]*>/gi, '');
          html = html.replace(/<!-- KAALZ_FILE_REDIRECT_START -->[\s\S]*?<!-- KAALZ_FILE_REDIRECT_END -->/g, '');
          html = html.replace('</head>', `<style>\n${inlineCss}\n</style>\n</head>`);
          html = html.replace(
            '</body>',
            `<script>window.__KAALZ_STANDALONE__ = true;</script>\n<script>\n${inlineJs}\n</script>\n</body>`,
          );

          fs.writeFileSync(path.join(distDir, 'kaal-z.html'), html, 'utf8');
          fs.writeFileSync(path.join(rootDir, 'kaal-z.html'), html, 'utf8');
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});

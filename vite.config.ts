import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import { config } from './config.ts';

function resolveBuildTimeMs(): number {
    const raw = process.env.BUILD_TIMESTAMP || process.env.SOURCE_DATE_EPOCH;
    if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
            // Values < 1e12 are Unix seconds (e.g. SOURCE_DATE_EPOCH); >= 1e12 are milliseconds.
            return parsed >= 1e12 ? parsed : parsed * 1000;
        }
    }
    return Date.now();
}

export default defineConfig(({ mode }) => {
    loadEnv(mode, '.', '');
    const buildTimeMs = resolveBuildTimeMs();
    const buildTimestamp = Math.floor(buildTimeMs / 1000); // Unix timestamp
    const now = new Date(buildTimeMs);
    const buildVersion = `v${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}-${String(now.getUTCHours()).padStart(2, '0')}${String(now.getUTCMinutes()).padStart(2, '0')}`;

    // Cache-bust favicon, icons, and manifest references
    const cacheBustAssets = (html: string) => html
        .replace(/href="\/favicon(-\d+x\d+)?\.webp"/g,
            (_match, size) => `href="/favicon${size || ''}.webp?v=${buildTimestamp}"`)
        .replace('href="/favicon.ico"',
            `href="/favicon.ico?v=${buildTimestamp}"`)
        .replace('href="/apple-touch-icon.webp"',
            `href="/apple-touch-icon.webp?v=${buildTimestamp}"`)
        .replace(/href="\/android-chrome-(\d+x\d+)\.webp"/g,
            (_match, size) => `href="/android-chrome-${size}.webp?v=${buildTimestamp}"`)
        .replace('href="/site.webmanifest"',
            `href="/site.webmanifest?v=${buildTimestamp}"`);

    return {
      define: {
        '__BUILD_TIMESTAMP__': buildTimestamp,
        '__BUILD_VERSION__': JSON.stringify(buildVersion),
        // Baked at build time so the Footer year is identical in the prerendered
        // HTML and the client bundle (avoids a hydration mismatch).
        '__BUILD_YEAR__': now.getUTCFullYear()
      },
      resolve: {
        alias: {
          '@': path.resolve(import.meta.dirname, '.'),
        }
      },
      build: {
        // Enable minification and compression
        minify: 'terser',
        terserOptions: {
          compress: {
            drop_console: false, // Keep console for debugging
            drop_debugger: true
          },
          mangle: {
            keep_fnames: true // Keep function names to help debug
          }
        },
        // Asset optimization
        // Inline small images/fonts up to 4KB, but never inline CSS: inlining CSS
        // as a data:text/css URL forces 'data:' into the CSP style-src.
        assetsInlineLimit: (filePath: string) => filePath.endsWith('.css') ? false : undefined,
        cssCodeSplit: true, // Split CSS into separate chunks
        rollupOptions: {
          output: {
            // Manual chunk splitting for better caching
            manualChunks(id) {
              if (id.includes('node_modules/react-dom') || id.includes('node_modules/react/')) {
                return 'react-vendor';
              }
            }
          }
        }
      },
      plugins: [
        {
          name: 'inject-config-and-cache-bust',
          transformIndexHtml(html) {
            // Replace config placeholders with actual values
            html = html
              .replace(
                'window.__ADS_ENABLED__ = true;',
                `window.__ADS_ENABLED__ = ${config.ads.enabled};`
              )
              .replace(
                'window.__ANALYTICS_ENABLED__ = true;',
                `window.__ANALYTICS_ENABLED__ = ${config.analytics.enabled};`
              )
              .replace(
                "window.__GA_ID__ = 'G-0HVHB49RDP';",
                `window.__GA_ID__ = '${config.analytics.gaId}';`
              );

            return cacheBustAssets(html);
          }
        },
        {
          name: 'generate-service-worker',
          generateBundle() {
            this.emitFile({
              type: 'asset',
              fileName: 'sw.js',
              source: [
                `const BUILD_VERSION = '${buildTimestamp}';`,
                `const CACHE_NAME = 'bsod-v' + BUILD_VERSION;`,
                ``,
                `self.addEventListener('install', () => self.skipWaiting());`,
                ``,
                `self.addEventListener('activate', (event) => {`,
                `  event.waitUntil(`,
                `    caches.keys()`,
                `      .then((names) => Promise.all(`,
                `        names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))`,
                `      ))`,
                `      .then(() => self.clients.claim())`,
                `  );`,
                `});`,
                ``,
                `self.addEventListener('fetch', (event) => {`,
                `  let url;`,
                `  try { url = new URL(event.request.url); } catch { return; }`,
                `  const isStaticAsset = event.request.method === 'GET' &&`,
                `    url.origin === self.location.origin &&`,
                `    (url.pathname.startsWith('/assets/') || url.pathname === '/styles.css');`,
                `  if (isStaticAsset) {`,
                `    // Hashed build output (and the build-busted stylesheet) is immutable:`,
                `    // cache-first, populated on first fetch. Without this, the navigation`,
                `    // fallback below served cached HTML whose JS/CSS requests failed, so`,
                `    // every offline fallback page was broken. Any cache failure (blocked`,
                `    // storage, quota) degrades to a plain network fetch — never to a`,
                `    // failed request.`,
                `    event.respondWith(`,
                `      caches.open(CACHE_NAME)`,
                `        .then((cache) => cache.match(event.request).catch(() => undefined))`,
                `        .catch(() => undefined)`,
                `        .then((hit) => hit || fetch(event.request).then((res) => {`,
                `          if (res.ok && res.type === 'basic') {`,
                `            // Clone before returning: once the page reads the body, clone() throws.`,
                `            const copy = res.clone();`,
                `            event.waitUntil(caches.open(CACHE_NAME)`,
                `              .then((cache) => cache.put(event.request, copy))`,
                `              .catch(() => {}));`,
                `          }`,
                `          return res;`,
                `        }))`,
                `    );`,
                `    return;`,
                `  }`,
                `  if (event.request.mode === 'navigate') {`,
                `    event.respondWith(`,
                `      fetch(event.request)`,
                `        .then((res) => {`,
                `          if (res.ok && res.type === 'basic') {`,
                `            const clone = res.clone();`,
                `            event.waitUntil(`,
                `              caches.open(CACHE_NAME)`,
                `                .then((c) => c.put(event.request, clone))`,
                `                .catch(() => {})`,
                `            );`,
                `          }`,
                `          return res;`,
                `        })`,
                `        .catch(() =>`,
                `          caches.match(event.request)`,
                `            .then((hit) => hit || caches.match('/'))`,
                `            .catch(() => undefined)`,
                `            .then((hit) => hit || Response.error())`,
                `        )`,
                `    );`,
                `  }`,
                `});`,
              ].join('\n')
            });
          }
        },
      ]
    };
});

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname } from 'path';
import { routePreloadTags } from './routePreloads.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const distDir = path.join(root, 'dist');
const indexPath = path.join(distDir, 'index.html');
const ssrEntry = path.join(root, 'dist-ssr', 'entry-server.js');
const ROOT_MARKER = '<div id="root"></div>';
const SITE_URL = 'https://bsod.windowsforum.com';
const HOME_DESCRIPTION = 'Free AI-powered Blue/Black Screen of Death analyzer. Upload Windows crash dump files or supported archives and get actionable diagnostics. Analyzes both classic blue and modern black crash screens.';
const HOME_HEAD = [
  '<title>BSOD AI Analyzer - Instant Windows Crash Dump Analysis</title>',
  `<meta name="description" content="${HOME_DESCRIPTION}"/>`,
  '<meta name="robots" content="index, follow"/>',
  `<link rel="canonical" href="${SITE_URL}/"/>`,
  '<meta property="og:type" content="website"/>',
  '<meta property="og:title" content="BSOD AI Analyzer - Instant Windows Crash Dump Analysis"/>',
  `<meta property="og:description" content="${HOME_DESCRIPTION}"/>`,
  `<meta property="og:url" content="${SITE_URL}/"/>`,
  `<meta property="og:image" content="${SITE_URL}/og-image.webp"/>`,
  '<meta name="twitter:card" content="summary_large_image"/>',
  '<meta name="twitter:title" content="BSOD AI Analyzer - Instant Windows Crash Dump Analysis"/>',
  `<meta name="twitter:description" content="${HOME_DESCRIPTION}"/>`,
].join('\n    ');

function fail(msg) {
  console.error(`[prerender] ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(indexPath)) fail('dist/index.html not found — run vite build + generate-sri first.');
if (!fs.existsSync(ssrEntry)) fail('dist-ssr/entry-server.js not found — run the SSR build first.');

const { render, renderAsync } = await import(pathToFileURL(ssrEntry).href);
if (typeof render !== 'function') fail('entry-server did not export a render() function.');
if (typeof renderAsync !== 'function') fail('entry-server did not export a renderAsync() function.');

const indexHtml = fs.readFileSync(indexPath, 'utf-8');
if (!indexHtml.includes(ROOT_MARKER)) fail(`root marker "${ROOT_MARKER}" not found in dist/index.html.`);

// React emits route metadata at the start of its rendered app markup. Copy that
// same metadata into the actual document head so crawlers see it without JS.
// Keep the app markup intact: removing React-owned nodes breaks hydration.
function headForRoute(appHtml, route) {
  if (route === '/') return HOME_HEAD;
  const start = appHtml.indexOf('<title>');
  const canonical = start < 0 ? null : /<link rel="canonical"[^>]*\/>/.exec(appHtml.slice(start));
  if (!canonical) fail(`${route} has no prerendered title and canonical link.`);
  const head = appHtml.slice(start, start + canonical.index + canonical[0].length);
  if (!/<meta name="description" content="[^"]+"\/>/.test(head)) {
    fail(`${route} has no prerendered meta description.`);
  }
  if (!head.includes(`href="${SITE_URL}${route}"`)) {
    fail(`${route} has an unexpected canonical URL.`);
  }
  return head;
}

const assetsDir = path.join(distDir, 'assets');
const assets = fs.readdirSync(assetsDir);
const sriPath = path.join(distDir, 'sri-mapping.json');
const integrity = fs.existsSync(sriPath) ? JSON.parse(fs.readFileSync(sriPath, 'utf-8')) : {};

function preloadsFor(chunkName, route) {
  if (!chunkName) return [];
  const tags = routePreloadTags({
    chunkName, assets, integrity, html: indexHtml,
    readAsset: file => fs.readFileSync(path.join(assetsDir, file), 'utf-8'),
  });
  if (!tags) console.warn(`[prerender] ${route}: no ${chunkName}-*.js chunk found, so nothing is preloaded.`);
  return tags ?? [];
}

// Inject rendered app markup into the SRI'd index.html template (prerender runs
// after generate-sri, so integrity attributes are already present and inherited).
// A replacer FUNCTION is required: a string replacement would interpret `$&`,
// "$`", "$'" and $<n> sequences inside appHtml as substitution patterns.
function writePrerendered(file, appHtml, route, chunkName) {
  const head = [headForRoute(appHtml, route), ...preloadsFor(chunkName, route)].join('\n    ');
  const out = indexHtml
    .replace(/<title>[\s\S]*?<\/title>/i, '')
    .replace('</head>', () => `    ${head}\n</head>`)
    .replace(ROOT_MARKER, () => `<div id="root">${appHtml}</div>`);
  fs.writeFileSync(file, out);
  return Buffer.byteLength(out);
}

// --- Homepage: Home is eager, so the synchronous render captures it fully. ---
const homeHtml = render('/');
if (!homeHtml || !homeHtml.includes('Decode Your Windows Crash Screen')) {
  fail('Prerendered homepage HTML is empty or missing the hero — aborting so we never ship a blank page.');
}
const homeBytes = writePrerendered(path.join(distDir, 'index.prerendered.html'), homeHtml, '/');
console.log(`[prerender] / -> index.prerendered.html (${homeBytes} bytes; #root ${homeHtml.length} chars)`);

// --- Inner routes: each page is React.lazy(), so they need the Suspense-aware
// renderAsync. Each result is validated against a content marker so we never ship a
// page that only captured the <Loader/> fallback (i.e. the lazy chunk didn't resolve).
// A route that errors or doesn't resolve is SKIPPED (not fatal) — it simply falls
// back to the client-rendered shell, so the build never breaks on one bad route.
// Filenames are <route>.html; server.js scans dist/prerendered/ and serves each by route.
const ROUTES = [
  { path: '/about',         file: 'about.html',         chunk: 'About',         marker: 'Our Mission' },
  { path: '/documentation', file: 'documentation.html', chunk: 'Documentation', marker: 'Getting Started' },
  { path: '/donate',        file: 'donate.html',        chunk: 'Donate',        marker: 'Why Donate' },
  { path: '/analyzer',      file: 'analyzer.html',      chunk: 'Analyzer',      marker: 'BSOD Dump Analyzer' },
  { path: '/stats',         file: 'stats.html',         chunk: 'Stats',         marker: 'Crash Statistics' },
  { path: '/privacy',       file: 'privacy.html',       chunk: 'Privacy',       marker: 'The short version' },
];

const prerenderedDir = path.join(distDir, 'prerendered');
fs.mkdirSync(prerenderedDir, { recursive: true });

let ok = 0;
let skipped = 0;
for (const r of ROUTES) {
  try {
    const html = await renderAsync(r.path);
    // An outlined Suspense boundary ships the Loader as the visible page with the
    // content in a hidden segment that only a client script reveals (issue #243).
    // The content marker sits inside that hidden segment, so check this first.
    if (html && (html.includes('<!--$?-->') || html.includes('hidden id="S:'))) {
      fail(`${r.path} rendered an outlined Suspense boundary (<!--$?--> / hidden id="S:"); ` +
        'the page would ship a Loader with its content hidden. Keep progressiveChunkSize: Infinity in entry-server.tsx.');
    }
    if (!html || !html.includes(r.marker)) {
      console.warn(
        `[prerender] ${r.path} SKIPPED: content marker "${r.marker}" not found ` +
        `(${html ? html.length : 0} chars) — route falls back to the client-rendered shell.`
      );
      skipped++;
      continue;
    }
    const bytes = writePrerendered(path.join(prerenderedDir, r.file), html, r.path, r.chunk);
    console.log(`[prerender] ${r.path} -> prerendered/${r.file} (${bytes} bytes; #root ${html.length} chars)`);
    ok++;
  } catch (e) {
    console.warn(
      `[prerender] ${r.path} SKIPPED: render error — ${e && e.message ? e.message : e}. ` +
      `Route falls back to the client-rendered shell.`
    );
    skipped++;
  }
}

console.log(`[prerender] done: 1 homepage + ${ok} inner route(s) prerendered, ${skipped} skipped.`);

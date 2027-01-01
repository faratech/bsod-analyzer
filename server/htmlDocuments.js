// The production catch-all's HTML documents (issues #264, #448, #467): which
// prerendered markup each route gets, pre-compressed representations for zstd,
// br, and gzip, and RFC 9110 weak ETag / If-None-Match handling.
//
// Each route must get its OWN prerendered markup, or the client-rendered shell
// for routes that were not prerendered — never another route's, or hydration
// mismatches. ETags are computed from the exact bytes served (after
// injectSsoFlags), weakened (W/"...") when served with Content-Encoding, and
// revalidated with RFC 9110 weak If-None-Match comparison so compressed and
// uncompressed clients revalidate cleanly.
import crypto from 'crypto';
import zlib from 'node:zlib';
import { normalizeRoutePath } from '../shared/routePath.js';
import { negotiateEncoding } from './rawCompression.js';

export { normalizeRoutePath };

const PRECOMPRESS_BROTLI_QUALITY = 6;
const PRECOMPRESS_ZSTD_LEVEL = 3;

// dist/prerendered/<name>.html is served for the route "/<name>".
export function prerenderedRouteKey(fileName) {
  if (typeof fileName !== 'string' || !fileName.endsWith('.html')) return null;
  return '/' + fileName.slice(0, -5);
}

// The raw build documents are never served as files (issue #349): they would
// skip injectSsoFlags, the ETag policy and the per-route rule. Their URLs
// redirect to the route that serves the same markup; returns that route, or
// null for any other path.
const PRERENDERED_FILE_RE = /^\/prerendered\/([a-z0-9_-]+)\.html$/i;
export function buildHtmlRedirect(pathname) {
  const p = String(pathname || '');
  if (p === '/index.html' || p === '/index.prerendered.html') return '/';
  const match = p.match(PRERENDERED_FILE_RE);
  return match ? '/' + match[1] : null;
}

export function htmlEtag(html) {
  return '"' + crypto.createHash('sha256').update(html).digest('base64url').slice(0, 27) + '"';
}

function parseEntityTags(value) {
  const tags = [];
  const re = /\s*(?:W\/)?("[^"]*")\s*(?:,|$)/gy;
  const raw = String(value);
  let match;
  while (re.lastIndex < raw.length && (match = re.exec(raw))) tags.push(match[1]);
  return tags;
}

// RFC 9110 §13.1.2 weak comparison against If-None-Match: "*" or a
// comma-separated list of entity-tags with optional W/ prefix on either side.
export function ifNoneMatchHits(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const raw = String(ifNoneMatch).trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const opaque = String(etag).trim().replace(/^W\//, '');
  if (!opaque) return false;
  return parseEntityTags(raw).includes(opaque);
}

function precompressHtml(html) {
  if (typeof html !== 'string' || html.length === 0) return {};
  const raw = Buffer.from(html, 'utf8');
  const encoded = {};
  if (typeof zlib.zstdCompressSync === 'function') {
    encoded.zstd = zlib.zstdCompressSync(raw, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: PRECOMPRESS_ZSTD_LEVEL }
    });
  }
  if (typeof zlib.brotliCompressSync === 'function') {
    encoded.br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: PRECOMPRESS_BROTLI_QUALITY,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length
      }
    });
  }
  if (typeof zlib.gzipSync === 'function') {
    encoded.gzip = zlib.gzipSync(raw);
  }
  return encoded;
}

// indexHtml: the client-rendered shell (dist/index.html).
// homeHtml: the prerendered homepage, served for "/" (defaults to the shell).
// routeHtml: { "/about": markup, ... } from dist/prerendered.
// transform: applied to every document before its ETag is computed
// (server.js passes injectSsoFlags).
// withEtags: false for the "Build not found" placeholder (no validators).
export function createHtmlDocuments({
  indexHtml,
  homeHtml,
  routeHtml = {},
  transform = html => html,
  withEtags = true
} = {}) {
  const buildEntry = html => {
    if (html === undefined) return { html: undefined, etag: undefined, compressed: {} };
    const etag = withEtags ? htmlEtag(html) : undefined;
    return { html, etag, compressed: precompressHtml(html) };
  };

  const shell = indexHtml === undefined ? undefined : transform(indexHtml);
  const home = homeHtml === undefined ? shell : transform(homeHtml);
  const routes = new Map();
  for (const [route, html] of Object.entries(routeHtml)) {
    // An empty prerender is treated as absent: the route gets the shell.
    if (typeof html === 'string' && html.length > 0) routes.set(route, transform(html));
  }

  const shellEntry = buildEntry(shell);
  const homeEntry = home === shell ? shellEntry : buildEntry(home);
  const routeEntries = new Map();
  for (const [route, html] of routes) {
    routeEntries.set(route, buildEntry(html));
  }

  function selectEntry(pathname) {
    const route = normalizeRoutePath(pathname);
    if (route === '/') return homeEntry;
    if (routeEntries.has(route)) return routeEntries.get(route);
    return shellEntry;
  }

  // The document and its ETag come from the same lookup, so they cannot
  // drift apart.
  function select(pathname) {
    const { html, etag } = selectEntry(pathname);
    return { html, etag };
  }

  // { status: 200, html, etag } (plus { body, encoding } when compression is
  // negotiated from pre-compressed startup buffers) or { status: 304, etag }
  // on a revalidation hit. etag is undefined only without a build; the caller
  // must not set the header.
  function resolve(pathname, ifNoneMatch, compression) {
    const entry = selectEntry(pathname);
    const { html, etag, compressed } = entry;
    let encoding = null;
    if (compression) {
      const acceptEncoding = typeof compression === 'string' ? compression : compression.acceptEncoding;
      const forced = typeof compression === 'object' && typeof compression.forceEncoding === 'string'
        ? compression.forceEncoding.toLowerCase()
        : null;
      const candidate = (forced && compressed[forced]) ? forced : negotiateEncoding(acceptEncoding);
      if (candidate && compressed[candidate]) encoding = candidate;
    }
    const responseEtag = etag ? (encoding ? `W/${etag}` : etag) : undefined;
    if (ifNoneMatchHits(ifNoneMatch, responseEtag)) {
      return encoding ? { status: 304, etag: responseEtag, encoding } : { status: 304, etag: responseEtag };
    }
    if (encoding) {
      return { status: 200, html, body: compressed[encoding], encoding, etag: responseEtag };
    }
    return { status: 200, html, etag: responseEtag };
  }

  return {
    indexHtml: shell,
    homeHtml: home,
    routeHtml: Object.fromEntries(routes),
    // Every HTML variant the server can serve (CSP inline-script hashes).
    variants: () => [shell, home, ...routes.values()].filter(html => html !== undefined),
    select,
    resolve
  };
}

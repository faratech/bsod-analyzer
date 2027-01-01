import zlib from 'node:zlib';
import { promisify } from 'node:util';

const PREFERRED_ENCODINGS = ['zstd', 'br', 'gzip', 'deflate'];
const DEFAULT_THRESHOLD_BYTES = 1024;
const DYNAMIC_BROTLI_QUALITY = 4;
const DYNAMIC_ZSTD_LEVEL = 3;
const NO_BODY_STATUS_CODES = new Set([101, 204, 304]);
const COMPRESSIBLE_APPLICATION_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/json',
  'application/ld+json',
  'application/manifest+json',
  'application/rss+xml',
  'application/xhtml+xml',
  'application/xml'
]);

const zstdCompressAsync = typeof zlib.zstdCompress === 'function' ? promisify(zlib.zstdCompress) : null;
const brotliCompressAsync = typeof zlib.brotliCompress === 'function' ? promisify(zlib.brotliCompress) : null;
const gzipAsync = typeof zlib.gzip === 'function' ? promisify(zlib.gzip) : null;
const deflateAsync = typeof zlib.deflate === 'function' ? promisify(zlib.deflate) : null;

function supportsEncoding(encoding) {
  if (encoding === 'zstd') return typeof zlib.zstdCompressSync === 'function';
  if (encoding === 'br') return typeof zlib.brotliCompressSync === 'function';
  if (encoding === 'gzip') return typeof zlib.gzipSync === 'function';
  if (encoding === 'deflate') return typeof zlib.deflateSync === 'function';
  return false;
}

function parseAcceptEncoding(value) {
  return String(value || '')
    .split(',')
    .map(part => {
      const [token, ...params] = part.trim().split(';');
      const encoding = token.trim().toLowerCase();
      if (!encoding) return null;
      const qParam = params.find(param => param.trim().toLowerCase().startsWith('q='));
      const q = qParam ? Number.parseFloat(qParam.split('=')[1]) : 1;
      return {
        encoding,
        q: Number.isFinite(q) ? q : 0
      };
    })
    .filter(Boolean);
}

export function negotiateEncoding(acceptEncoding) {
  const accepted = parseAcceptEncoding(acceptEncoding);
  if (accepted.length === 0) return null;

  let wildcardQ = null;
  const byEncoding = new Map();
  for (const item of accepted) {
    if (item.encoding === '*') {
      wildcardQ = item.q;
    } else {
      byEncoding.set(item.encoding, item.q);
    }
  }

  const candidates = PREFERRED_ENCODINGS
    .map((encoding, preference) => ({
      encoding,
      preference,
      q: byEncoding.has(encoding) ? byEncoding.get(encoding) : wildcardQ
    }))
    .filter(candidate => (candidate.q ?? 0) > 0 && supportsEncoding(candidate.encoding))
    .sort((a, b) => b.q - a.q || a.preference - b.preference);

  return candidates[0]?.encoding || null;
}

function normalizeHeaderValue(value) {
  if (Array.isArray(value)) return value.join(', ');
  return value === undefined || value === null ? '' : String(value);
}

function getHeader(res, name) {
  return normalizeHeaderValue(res.getHeader?.(name));
}

function appendVaryAcceptEncoding(res) {
  const current = getHeader(res, 'Vary');
  const values = current
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  if (!values.some(value => value.toLowerCase() === 'accept-encoding')) {
    values.push('Accept-Encoding');
  }
  res.setHeader('Vary', values.join(', '));
}

// RFC 9110 §8.8.3.2: applying content-coding alters the representation bytes,
// so a strong ETag computed on the identity body must be weakened (#467).
function weakenEtag(res) {
  const etag = getHeader(res, 'ETag').trim();
  if (etag && !etag.startsWith('W/')) {
    res.setHeader('ETag', `W/${etag}`);
  }
}

export function isCompressibleContentType(contentType) {
  const normalized = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith('text/')) return true;
  if (normalized === 'image/svg+xml') return true;
  if (COMPRESSIBLE_APPLICATION_TYPES.has(normalized)) return true;
  return /\+(json|xml)$/.test(normalized);
}

function toBuffer(payload) {
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (typeof payload === 'string') return Buffer.from(payload);
  return null;
}

function dynamicCompressionOptions(encoding, byteLength) {
  if (encoding === 'br') {
    return {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: byteLength
      }
    };
  }
  if (encoding === 'zstd') {
    return {
      params: {
        [zlib.constants.ZSTD_c_compressionLevel]: DYNAMIC_ZSTD_LEVEL
      }
    };
  }
  return undefined;
}

export function compressBuffer(buffer, encoding) {
  const opts = dynamicCompressionOptions(encoding, buffer.length);
  if (encoding === 'zstd') return zlib.zstdCompressSync(buffer, opts);
  if (encoding === 'br') return zlib.brotliCompressSync(buffer, opts);
  if (encoding === 'gzip') return zlib.gzipSync(buffer);
  if (encoding === 'deflate') return zlib.deflateSync(buffer);
  return buffer;
}

export async function compressBufferAsync(buffer, encoding) {
  const opts = dynamicCompressionOptions(encoding, buffer.length);
  if (encoding === 'zstd' && zstdCompressAsync) return zstdCompressAsync(buffer, opts);
  if (encoding === 'br' && brotliCompressAsync) return brotliCompressAsync(buffer, opts);
  if (encoding === 'gzip' && gzipAsync) return gzipAsync(buffer);
  if (encoding === 'deflate' && deflateAsync) return deflateAsync(buffer);
  return buffer;
}

function resolveForcedEncoding(forceEncoding, req, res, payload) {
  const value = typeof forceEncoding === 'function'
    ? forceEncoding(req, res, payload)
    : forceEncoding;
  const encoding = typeof value === 'string' ? value.toLowerCase() : null;
  return encoding && supportsEncoding(encoding) ? encoding : null;
}

export function selectCompression({ req, res, payload, options = {} }) {
  if (options.enabled === false || res.headersSent) return null;
  if (String(req?.method || '').toUpperCase() === 'HEAD') return null;
  if (NO_BODY_STATUS_CODES.has(res.statusCode)) return null;
  if (getHeader(res, 'Content-Encoding')) return null;
  if (/no-transform/i.test(getHeader(res, 'Cache-Control'))) return null;
  if (!isCompressibleContentType(getHeader(res, 'Content-Type'))) return null;

  const buffer = toBuffer(payload);
  const forcedEncoding = resolveForcedEncoding(options.forceEncoding, req, res, payload);
  const threshold = forcedEncoding
    ? (Number.isFinite(options.forceThreshold) ? options.forceThreshold : 0)
    : (Number.isFinite(options.threshold) ? options.threshold : DEFAULT_THRESHOLD_BYTES);
  if (!buffer || buffer.length < threshold) return null;

  const encoding = forcedEncoding || negotiateEncoding(req?.headers?.['accept-encoding']);
  if (!encoding) return null;
  return { buffer, encoding };
}

function applyCompressedHeaders(res, encoding, byteLength) {
  res.setHeader('Content-Encoding', encoding);
  res.setHeader('Content-Length', String(byteLength));
  appendVaryAcceptEncoding(res);
  weakenEtag(res);
}

export function maybeCompressPayload({ req, res, payload, options = {} }) {
  const selected = selectCompression({ req, res, payload, options });
  if (!selected) return payload;
  const compressed = compressBuffer(selected.buffer, selected.encoding);
  applyCompressedHeaders(res, selected.encoding, compressed.length);
  return compressed;
}

export async function maybeCompressPayloadAsync({ req, res, payload, options = {} }) {
  const selected = selectCompression({ req, res, payload, options });
  if (!selected) return payload;
  const compressed = await compressBufferAsync(selected.buffer, selected.encoding);
  if (res.headersSent || res.writableEnded || res.destroyed) return payload;
  applyCompressedHeaders(res, selected.encoding, compressed.length);
  return compressed;
}

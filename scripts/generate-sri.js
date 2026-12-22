import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { computeInlineScriptSources } from '../server/securityHeaders.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Generate SRI hash for a file
function generateSRIHash(filePath) {
  const content = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha384').update(content).digest('base64');
  return `sha384-${hash}`;
}

// A build without integrity must not ship (issues #180, #181).
function fail(message) {
  console.error(`[generate-sri] ${message}`);
  process.exit(1);
}

// Update HTML with SRI hashes
function updateHTMLWithSRI() {
  const distPath = path.join(__dirname, '..', 'dist');
  const htmlPath = path.join(distPath, 'index.html');
  const assetsPath = path.join(distPath, 'assets');
  
  if (!fs.existsSync(htmlPath)) {
    fail('dist/index.html not found. Run build first.');
  }
  
  let html = fs.readFileSync(htmlPath, 'utf8');
  const sriMapping = {};

  if (!fs.existsSync(assetsPath)) {
    fail('dist/assets not found. Run build first.');
  }

  const files = fs.readdirSync(assetsPath, { recursive: true }).map(file => file.split(path.sep).join('/'));
  for (const file of files) {
    if (!/\.(js|css)$/.test(file)) continue;
    sriMapping[file] = generateSRIHash(path.join(assetsPath, file));
  }

  function addIntegrityToTag(tag) {
    const assetMatch = tag.match(/\b(?:src|href)="\/assets\/([^"?]+)(?:\?[^"]*)?"/);
    if (!assetMatch) return tag;

    const sriHash = sriMapping[assetMatch[1]];
    if (!sriHash) {
      if (/^<script/i.test(tag) || /\.(js|css)$/.test(assetMatch[1])) {
        fail(`index.html references /assets/${assetMatch[1]}, which has no integrity hash.`);
      }
      return tag; // an image or font: integrity does not apply
    }

    const openingEnd = tag.indexOf('>');
    if (openingEnd === -1) return tag;

    let openingTag = tag.slice(0, openingEnd);
    const suffix = tag.slice(openingEnd);
    openingTag = openingTag.replace(/\s+integrity="[^"]*"/, '');
    openingTag = openingTag.replace(/\s+crossorigin(?:="[^"]*")?/, '');
    return `${openingTag} integrity="${sriHash}" crossorigin="anonymous"${suffix}`;
  }

  html = html.replace(/<script\b[^>]*\bsrc="\/assets\/[^"]+"[^>]*><\/script>/g, addIntegrityToTag);
  html = html.replace(/<link\b[^>]*\bhref="\/assets\/[^"]+"[^>]*>/g, addIntegrityToTag);

  // Chunks loaded through import() have no tag to carry an integrity attribute,
  // so an import map covers them (issue #181). Browsers without the
  // `integrity` field ignore it. It has to come before every module script and
  // modulepreload; prerendered pages inherit it from this template, and the
  // server hashes its text for the CSP like any other inline script.
  const importMap = JSON.stringify({
    integrity: Object.fromEntries(Object.entries(sriMapping)
      .filter(([file]) => file.endsWith('.js'))
      .map(([file, hash]) => [`/assets/${file}`, hash]))
  });
  html = html.replace(/<script type="importmap">[^<]*<\/script>\s*/, ''); // from an earlier run
  const firstModule = html.search(/<script\b[^>]*\btype="module"|<link\b[^>]*\brel="modulepreload"/);
  if (firstModule === -1) fail('index.html has no module script.');
  html = `${html.slice(0, firstModule)}<script type="importmap">${importMap}</script>\n    ${html.slice(firstModule)}`;

  // Save the SRI mapping for server validation
  fs.writeFileSync(
    path.join(distPath, 'sri-mapping.json'),
    JSON.stringify(sriMapping, null, 2)
  );

  // Record the inline script hashes present in the built template. The server
  // recomputes these from the SERVED bytes at startup (injectSsoFlags rewrites
  // script contents), so this file is a build artifact/audit trail, not the
  // runtime source of truth (issue #74).
  const inlineHashes = computeInlineScriptSources(html, {
    sha256: content => crypto.createHash('sha256').update(content).digest('base64')
  });
  fs.writeFileSync(
    path.join(distPath, 'inline-script-hashes.json'),
    JSON.stringify(inlineHashes, null, 2)
  );

  // Save updated HTML
  fs.writeFileSync(htmlPath, html);
  console.log('SRI hashes added to index.html');
  console.log('SRI mapping:', sriMapping);
  console.log('Inline script hashes:', inlineHashes);
}

updateHTMLWithSRI();

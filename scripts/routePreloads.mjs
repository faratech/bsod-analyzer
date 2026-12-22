// Modulepreload links for a route's own chunk. The entry script only asks for it
// after it has run, one round trip later than the browser could have.

// Static imports only: `import("./x.js")` is loaded on demand and stays that way.
const STATIC_IMPORT_RE = /(?:\bfrom|\bimport)\s*["']\.\/([\w.-]+\.js)["']/g;

// chunkName: the page's file name without hash. readAsset(file) returns its source.
// integrity: dist/sri-mapping.json. Chunks `html` already names are left out.
export function routePreloadTags({ chunkName, assets, readAsset, integrity, html }) {
  const entry = assets.find(file => file.startsWith(`${chunkName}-`) && /^[\w-]{8}\.js$/.test(file.slice(chunkName.length + 1)));
  if (!entry) return null;
  const found = new Set();
  const visit = file => {
    if (found.has(file) || !assets.includes(file)) return;
    found.add(file);
    for (const [, dependency] of readAsset(file).matchAll(STATIC_IMPORT_RE)) visit(dependency);
  };
  visit(entry);
  return [...found]
    .filter(file => !html.includes(`/assets/${file}"`))
    .map(file => `<link rel="modulepreload" href="/assets/${file}"${integrity[file] ? ` integrity="${integrity[file]}"` : ''} crossorigin="anonymous">`);
}

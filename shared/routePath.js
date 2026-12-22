// The server picks a route's prerendered markup by this path (issue #264), so the
// client must use the same rule or a URL like "/about/" hydrates against
// different chrome (issue #217). "/about/" -> "/about", "" or "///" -> "/".
export function normalizeRoutePath(pathname) {
  return String(pathname || '').replace(/\/+$/, '') || '/';
}

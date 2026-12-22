// Inner routes scripts/prerender.mjs writes to dist/prerendered/<file> and
// scripts/verify-hydration.mjs then checks. `marker` is text only the finished
// page contains.
export const ROUTES = [
  { path: '/about',         file: 'about.html',         chunk: 'About',         marker: 'Our Mission' },
  { path: '/documentation', file: 'documentation.html', chunk: 'Documentation', marker: 'Getting Started' },
  { path: '/donate',        file: 'donate.html',        chunk: 'Donate',        marker: 'Why Donate' },
  { path: '/analyzer',      file: 'analyzer.html',      chunk: 'Analyzer',      marker: 'BSOD Dump Analyzer' },
  { path: '/stats',         file: 'stats.html',         chunk: 'Stats',         marker: 'Crash Statistics' },
  { path: '/privacy',       file: 'privacy.html',       chunk: 'Privacy',       marker: 'The short version' },
];

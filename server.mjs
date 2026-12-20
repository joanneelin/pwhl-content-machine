// Local dev server: serves the site and the live caption API on one port.
//   1. Put your key in .env:  GEMINI_API_KEY=...
//   2. node server.mjs        (then open http://localhost:8000)
// No packages needed. The key stays on this machine; the browser never sees it.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));

// Minimal .env loader (KEY=value lines; # comments).
const envFile = join(ROOT, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const { default: caption } = await import('./api/caption.mjs');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8'
};
// Only serve the site's own files, never .env, the API source or the server itself.
const PUBLIC = /^\/(index\.html|css\/|js\/|data\/data\.js$|assets\/)/;

const PORT = Number(process.env.PORT) || 8000;
createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (path === '/api/caption') return caption(req, res);
  const file = path === '/' ? '/index.html' : normalize(path);
  if (!PUBLIC.test(file)) { res.statusCode = 404; return res.end('Not found'); }
  try {
    const full = join(ROOT, file);
    if (!(await stat(full)).isFile()) throw 0;
    res.setHeader('content-type', TYPES[extname(full)] || 'application/octet-stream');
    res.setHeader('cache-control', 'no-cache');
    res.end(await readFile(full));
  } catch {
    res.statusCode = 404;
    res.end('Not found');
  }
}).listen(PORT, () => {
  console.log(`Content Machine on http://localhost:${PORT}`);
  console.log(process.env.GEMINI_API_KEY ? `Live captions ON (model: ${process.env.GEMINI_MODEL || 'gemini-flash-lite-latest'})` : 'Live captions OFF: add GEMINI_API_KEY to .env');
});

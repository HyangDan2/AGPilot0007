#!/usr/bin/env node
/**
 * Minimal single-threaded static server for the UAT harness. The sandbox caps
 * user processes/threads at 256, so Chromium plus a threaded server starves
 * each other; one async Node server keeps the budget for the browser.
 *
 *   node tools/qa/hf013-serve.mjs --root dist --port 4173
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};
const root = path.resolve(flag('root', 'dist'));
const port = Number(flag('port', '4173'));
const host = flag('host', '127.0.0.1');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.cube': 'text/plain',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain',
  '.ico': 'image/x-icon',
};

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://${host}:${port}`);
  let file = path.join(root, decodeURIComponent(url.pathname));
  if (file.endsWith('/')) file = path.join(file, 'index.html');
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) {
      // SPA fallback: the app is a single page.
      file = path.join(root, 'index.html');
    }
    const stream = fs.createReadStream(file);
    stream.on('error', () => {
      response.writeHead(404).end('not found');
    });
    response.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    stream.pipe(response);
  });
});

server.listen(port, host, () => {
  console.log(`[serve] ${root} on http://${host}:${port}`);
});

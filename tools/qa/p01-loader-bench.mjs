#!/usr/bin/env node
/**
 * P0.1 — weight-loader memory bench (JS side, Node 22).
 *
 * Compares the two ways the app has read a cached graph:
 *   old: chunk list -> one contiguous copy -> `bytes.slice()` for the cache
 *        put -> SHA-256 digest  (3 full copies alive at peak)
 *   new: one preallocated buffer -> `new Response(bytes)` (the Response copies
 *        internally, no `slice()`) -> digest  (2 copies at peak)
 *
 * Usage: node tools/qa/p01-loader-bench.mjs <file> <old|new|rebuild>
 * Prints { pattern, bytes, peakDeltaMb }.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const CHUNK = 64 * 1024;

function rssMb() {
  const line = process.memoryUsage();
  return line.rss / (1024 * 1024);
}


const peak = () => process.resourceUsage().maxRSS / 1024; // KiB -> MB

async function oldPattern(bytes) {
  const chunks = [];
  let loaded = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    const chunk = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.byteLength));
    chunks.push(new Uint8Array(chunk)); // the reader hands out fresh chunks
    loaded += chunk.byteLength;
  }
  const joined = new Uint8Array(loaded);
  let cursor = 0;
  for (const chunk of chunks) {
    joined.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  const cachedCopy = joined.slice(); // old `new Response(bytes.slice())`
  const digest = createHash('sha256').update(joined).digest('hex');
  return { cachedCopy, digest };
}

async function newPattern(bytes) {
  const buffer = new Uint8Array(bytes.byteLength);
  let loaded = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    const chunk = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.byteLength));
    buffer.set(chunk, loaded);
    loaded += chunk.byteLength;
  }
  // `new Response(buffer)` copies the bytes into the body; no extra slice().
  const body = new Response(buffer);
  const digest = createHash('sha256').update(buffer).digest('hex');
  return { body, digest };
}

const [, , file, pattern] = process.argv;
if (!file || !pattern) {
  console.error('usage: node tools/qa/p01-loader-bench.mjs <file> <old|new|rebuild>');
  process.exit(2);
}

const base = rssMb();
const source = new Uint8Array(await readFile(file));
const afterRead = peak();

let retained;
if (pattern === 'old') retained = await oldPattern(source);
else if (pattern === 'new') retained = await newPattern(source);
else if (pattern === 'rebuild') {
  // Cache hit while the previous run's buffer is still retained (the mobile
  // terminate-then-rebuild pattern): read + hash + a second session copy.
  const first = await newPattern(source);
  retained = { first, second: await newPattern(source) };
} else {
  console.error(`unknown pattern ${pattern}`);
  process.exit(2);
}

if (!retained) throw new Error('pattern produced nothing');
console.log(
  JSON.stringify({
    pattern,
    file: file.split('/').pop(),
    bytesMb: Math.round((source.byteLength / (1024 * 1024)) * 10) / 10,
    rssBeforeReadMb: Math.round(base * 10) / 10,
    peakAfterReadMb: Math.round(afterRead * 10) / 10,
    peakProcessMb: Math.round(peak() * 10) / 10,
    peakDeltaMb: Math.round((peak() - base) * 10) / 10,
  }),
);

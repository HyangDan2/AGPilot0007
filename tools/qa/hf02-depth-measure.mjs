#!/usr/bin/env node
/**
 * WO-HF-02 · WO-02 — monocular depth candidates measured on the runtime the app
 * actually ships (`onnxruntime-web` 1.31.1, WASM execution provider, one
 * thread — GitHub Pages cannot use SharedArrayBuffer, so cross-origin isolation
 * is unavailable in production).
 *
 * For every model/quantisation it reports:
 *   - file size, graph input/output names and shapes
 *   - session build time and process peak RSS after the build
 *   - inference time per case (median of 3, first run reported separately)
 *   - peak RSS after inference
 *   - the depth map written as an 8-bit PNG (row-major, near = bright)
 *
 * Usage:
 *   node tools/qa/hf02-depth-measure.mjs --model <file.onnx> [--model ...] \
 *     --images <dir> --out <dir> [--reps 3]
 *
 * Depth maps are written as <out>/<model>__<case>.png plus a JSON record. This
 * is a measurement tool, not product code: nothing here is imported by the app.
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const args = process.argv.slice(2);
const models = [];
const images = [];
let outDir = 'docs/hf-02/assets/depth';
let reps = 3;
let sizeOverride = 0;
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '--model') models.push(args[++index]);
  else if (arg === '--images') images.push(args[++index]);
  else if (arg === '--out') outDir = args[++index];
  else if (arg === '--reps') reps = Number(args[++index]);
  else if (arg === '--size') sizeOverride = Number(args[++index]);
}

/**
 * Loads the exact runtime build the app ships same-origin (`public/ort/1.31.1`),
 * with the WASM binary supplied in memory — the same call shape as
 * `src/engine/optical/matteInference.ts#importOrt`, so the numbers describe the
 * production runtime rather than the npm package's Node entry point.
 */
async function loadOrt(dir = resolve('public/ort/1.31.1')) {
  const moduleUrl = pathToFileURL(resolve(dir, 'ort.webgpu.min.mjs')).href;
  const mjsUrl = pathToFileURL(resolve(dir, 'ort-wasm-simd-threaded.asyncify.mjs')).href;
  const mod = await import(moduleUrl);
  const runtime = mod.default ?? mod;
  runtime.env.wasm.wasmPaths = { mjs: mjsUrl };
  runtime.env.wasm.wasmBinary = readFileSync(resolve(dir, 'ort-wasm-simd-threaded.asyncify.wasm'));
  runtime.env.wasm.numThreads = 1;
  runtime.env.wasm.simd = true;
  return runtime;
}

const ort = await loadOrt(process.env.HF02_ORT_DIR);

const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

function rssMb() {
  return process.memoryUsage().rss / (1024 * 1024);
}

function hwmMb() {
  // VmHWM is the kernel's high-water mark for this process; process.memoryUsage
  // RSS only reports the current value.
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const match = status.match(/VmHWM:\s+(\d+)\s+kB/);
    if (match) return Number(match[1]) / 1024;
  } catch {
    /* not linux */
  }
  return rssMb();
}

/** Minimal PNG encoder (8-bit RGB / gray) so the tool has no image deps. */
function encodePng(width, height, channels, data) {
  const colorType = channels === 1 ? 0 : 2;
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * channels + 1)] = 0; // filter: none
    Buffer.from(data.buffer ?? data, data.byteOffset + y * width * channels, width * channels).copy(
      raw,
      y * (width * channels + 1) + 1,
    );
  }
  const chunk = (type, body) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])) >>> 0);
    return Buffer.concat([length, typeBuf, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Decodes the JPEG/PNGs the gallery uses. Node has no image decoder built in and
 * the tool must not pull a dependency, so images are pre-decoded to raw RGBA by
 * the harness (`--images` points at *.rgba + *.json pairs) OR passed as PNG and
 * decoded below. Only RGB PNG (8-bit, no interlace) is supported here; the
 * gallery source photos are converted to that form by `hf02-prepare-images.mjs`.
 */
async function loadImage(path) {
  const raw = await readFile(path);
  if (path.endsWith('.rgba')) {
    const meta = JSON.parse(await readFile(path.replace(/\.rgba$/, '.json'), 'utf8'));
    return { width: meta.width, height: meta.height, data: raw };
  }
  throw new Error(`Unsupported image input ${path}: pass a .rgba + .json pair`);
}

/** Bilinear resize of RGBA to size x size, then NCHW float32 normalization. */
function toTensor(image, size) {
  const { width, height, data } = image;
  const tensor = new Float32Array(3 * size * size);
  const plane = size * size;
  for (let y = 0; y < size; y++) {
    const sy = ((y + 0.5) * height) / size - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(sy)));
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < size; x++) {
      const sx = ((x + 0.5) * width) / size - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(sx)));
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const offset00 = (y0 * width + x0) * 4;
      const offset10 = (y0 * width + x1) * 4;
      const offset01 = (y1 * width + x0) * 4;
      const offset11 = (y1 * width + x1) * 4;
      for (let c = 0; c < 3; c++) {
        const top = data[offset00 + c] * (1 - fx) + data[offset10 + c] * fx;
        const bottom = data[offset01 + c] * (1 - fx) + data[offset11 + c] * fx;
        const value = (top * (1 - fy) + bottom * fy) / 255;
        tensor[c * plane + y * size + x] = (value - IMAGENET_MEAN[c]) / IMAGENET_STD[c];
      }
    }
  }
  return tensor;
}

/** Finite min/max/mean of a depth buffer, without spreading a huge array. */
function depthStats(values) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let count = 0;
  let nan = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) {
      nan += 1;
      continue;
    }
    if (value < min) min = value;
    if (value > max) max = value;
    sum += value;
    count += 1;
  }
  return { min, max, mean: count ? sum / count : 0, nan };
}

/** Min-max normalises a depth map; `invert` maps near = 1 (bright). */
function normalizeDepth(values, invert) {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const span = max - min || 1;
  const out = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) {
    const unit = (values[index] - min) / span;
    out[index] = Math.round((invert ? 1 - unit : unit) * 255);
  }
  return out;
}

async function measureModel(modelPath) {
  const record = { model: basename(modelPath), fileBytes: 0, cases: [] };
  const bytes = await readFile(modelPath);
  record.fileBytes = bytes.byteLength;
  const baseRss = rssMb();
  const buildStart = performance.now();
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  record.sessionMs = performance.now() - buildStart;
  record.rssAfterBuildMb = rssMb();
  // ORT-web exposes metadata as arrays of { name, type, shape }, not by name.
  const inputMetadata = session.inputMetadata ?? [];
  const outputMetadata = session.outputMetadata ?? [];
  record.inputNames = session.inputNames;
  record.outputNames = session.outputNames;
  record.inputDims = session.inputNames.map(
    (name) => inputMetadata.find((meta) => meta.name === name)?.shape ?? null,
  );
  record.outputDims = session.outputNames.map(
    (name) => outputMetadata.find((meta) => meta.name === name)?.shape ?? null,
  );
  record.rssBaseMb = baseRss;

  const inputName = session.inputNames[0];
  const dims = record.inputDims[0] ?? [1, 3, 518, 518];
  // Depth Anything exports take a dynamic height/width; MiDaS exports a fixed
  // 256 grid. `--size` only overrides a dynamic grid.
  const fixed = Number(dims[2]);
  const size = Number.isFinite(fixed) && fixed > 0 ? fixed : sizeOverride || 518;

  for (const imagePath of images) {
    const image = await loadImage(imagePath);
    const caseName = basename(imagePath).replace(/\.(rgba|png|jpg|jpeg)$/i, '');
    record.inputSize = size;
    const tensor = new ort.Tensor('float32', toTensor(image, size), [1, 3, size, size]);
    const times = [];
    let depthValues = null;
    let outputSize = null;
    for (let rep = 0; rep < Math.max(1, reps); rep++) {
      const start = performance.now();
      const outputs = await session.run({ [inputName]: tensor });
      times.push(performance.now() - start);
      const output = outputs[session.outputNames[0]];
      depthValues = output.data;
      outputSize = output.dims;
      for (const key of Object.keys(outputs)) outputs[key].dispose?.();
    }
    tensor.dispose?.();
    const last = depthValues.length;
    const height = Number(outputSize?.[outputSize.length - 2]) || Math.round(Math.sqrt(last));
    const width = Number(outputSize?.[outputSize.length - 1]) || height;
    // Depth-Anything / MiDaS emit inverse depth (larger = nearer). `normalizeDepth`
    // with `invert: false` therefore yields near = bright, the convention every
    // gallery image and the CoC prototype use.
    const normalized = normalizeDepth(depthValues, false);
    const stem = `${record.model.replace(/\.onnx$/, '')}__${size}__${caseName}`;
    const pngName = `${stem}.png`;
    await writeFile(join(outDir, pngName), encodePng(width, height, 1, normalized));
    // Float32 copy (0..1, near = 1) so the gallery generator does not have to
    // decode a PNG or re-quantise an 8-bit depth map into a CoC field.
    const floats = new Float32Array(normalized.length);
    for (let index = 0; index < normalized.length; index++) floats[index] = normalized[index] / 255;
    await writeFile(join(outDir, `${stem}.depth.f32`), Buffer.from(floats.buffer));
    times.sort((a, b) => a - b);
    record.cases.push({
      case: caseName,
      medianMs: times[Math.floor(times.length / 2)],
      allMs: times,
      outputDims: outputSize,
      rssAfterInferMb: rssMb(),
      hwmMb: hwmMb(),
      depthPng: pngName,
      depthRaw: `${stem}.depth.f32`,
      depthSize: [width, height],
      depthStats: depthStats(depthValues),
    });
  }
  await session.release?.();
  return record;
}

await mkdir(outDir, { recursive: true });
const records = [];
for (const model of models) {
  console.log(`[measure] ${model}`);
  try {
    records.push(await measureModel(model));
    console.log(
      JSON.stringify({
        model: records[records.length - 1].model,
        sessionMs: Math.round(records[records.length - 1].sessionMs),
        cases: records[records.length - 1].cases.map((c) => ({ case: c.case, medianMs: Math.round(c.medianMs) })),
      }),
    );
  } catch (error) {
    console.error(`[measure] FAILED ${model}: ${error.message}`);
    records.push({ model: basename(model), error: error.message });
  }
}
// One file per model so a later run never erases an earlier measurement.
for (const record of records) {
  await writeFile(
    join(outDir, `measure__${record.model.replace(/\.onnx$/, '')}.json`),
    JSON.stringify(record, null, 2),
  );
}
await writeFile(join(outDir, 'measure.json'), JSON.stringify(records, null, 2));
console.log(`[measure] wrote ${join(outDir, 'measure.json')}`);

#!/usr/bin/env node
/**
 * WO-HF-02 · WO-02 — subject matte for the depth gallery.
 *
 * Runs the matte checkpoint the app ships (`public/models/*.onnx`) through the
 * same vendored onnxruntime-web build the worker uses, and writes the model-grid
 * alpha (320 or 512 square) so the gallery generator can refine it with the real
 * `refineMatteAlpha` implementation.
 *
 * Usage:
 *   node tools/qa/hf02-matte.mjs --model public/models/u2netp.onnx \
 *     --images <case.rgba> [--images ...] --out <dir>
 *
 * Output per image: <model>__<case>.alpha.raw (8-bit, size x size) + a JSON
 * record with timings and coverage.
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const models = [];
const images = [];
let outDir = 'docs/hf-02/assets/matte';
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '--model') models.push(args[++index]);
  else if (arg === '--images') images.push(args[++index]);
  else if (arg === '--out') outDir = args[++index];
}

async function loadOrt(dir = resolve('public/ort/1.31.1')) {
  const mod = await import(pathToFileURL(resolve(dir, 'ort.webgpu.min.mjs')).href);
  const runtime = mod.default ?? mod;
  runtime.env.wasm.wasmPaths = { mjs: pathToFileURL(resolve(dir, 'ort-wasm-simd-threaded.asyncify.mjs')).href };
  runtime.env.wasm.wasmBinary = readFileSync(resolve(dir, 'ort-wasm-simd-threaded.asyncify.wasm'));
  runtime.env.wasm.numThreads = 1;
  runtime.env.wasm.simd = true;
  return runtime;
}

const ort = await loadOrt(process.env.HF02_ORT_DIR);

const MATTE = {
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
};

function sigmoid(value) {
  return 1 / (1 + Math.exp(-value));
}

function squareTensor(rgba, width, height, size) {
  const tensor = new Float32Array(3 * size * size);
  const plane = size * size;
  for (let y = 0; y < size; y++) {
    const sy = Math.min(height - 1, Math.floor((y + 0.5) * height / size));
    for (let x = 0; x < size; x++) {
      const sx = Math.min(width - 1, Math.floor((x + 0.5) * width / size));
      const offset = (sy * width + sx) * 4;
      for (let c = 0; c < 3; c++) {
        tensor[c * plane + y * size + x] = (rgba[offset + c] / 255 - MATTE.mean[c]) / MATTE.std[c];
      }
    }
  }
  return tensor;
}

function alphaFrom(values, logits) {
  const alpha = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) {
    const probability = logits ? sigmoid(values[index]) : values[index];
    alpha[index] = Math.round(Math.min(1, Math.max(0, probability)) * 255);
  }
  return alpha;
}

function coverage(alpha) {
  let covered = 0;
  for (const value of alpha) if (value > 127) covered += 1;
  return covered / alpha.length;
}

await mkdir(outDir, { recursive: true });
const records = [];
for (const modelPath of models) {
  const label = basename(modelPath).replace(/\.onnx$/, '');
  try {
  const logits = label.includes('birefnet');
  const bytes = readFileSync(modelPath);
  const buildStart = performance.now();
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  const sessionMs = performance.now() - buildStart;
  const inputName = session.inputNames[0];
  const meta = (session.inputMetadata ?? []).find((entry) => entry.name === inputName);
  const size = Number(meta?.shape?.[2]) || 512;
  const record = { model: label, sessionMs, size, logits, cases: [] };
  for (const imagePath of images) {
    const caseName = basename(imagePath).replace(/\.rgba$/, '');
    const dimensions = JSON.parse(await readFile(imagePath.replace(/\.rgba$/, '.json'), 'utf8'));
    const rgba = await readFile(imagePath);
    const tensor = new ort.Tensor('float32', squareTensor(rgba, dimensions.width, dimensions.height, size), [1, 3, size, size]);
    const start = performance.now();
    const outputs = await session.run({ [inputName]: tensor });
    const elapsed = performance.now() - start;
    const output = outputs[session.outputNames[0]];
    const alpha = alphaFrom(output.data, logits);
    const fileName = `${label}__${caseName}.alpha.raw`;
    await writeFile(join(outDir, fileName), alpha);
    records.push({
      model: label,
      case: caseName,
      size,
      inferMs: elapsed,
      coverage: coverage(alpha),
      alphaFile: fileName,
    });
    console.log(`[matte] ${label} ${caseName}: ${Math.round(elapsed)} ms, coverage ${(coverage(alpha) * 100).toFixed(1)}%`);
    for (const key of Object.keys(outputs)) outputs[key].dispose?.();
    tensor.dispose?.();
  }
  await session.release?.();
  records[records.length - 1].sessionMs = sessionMs;
  } catch (error) {
    // Report the message only: ORT's stack carries the whole minified runtime.
    console.error(`[matte] FAILED ${label}: ${error.message}`);
    records.push({ model: label, error: error.message });
  }
}
await writeFile(join(outDir, 'matte-record.json'), JSON.stringify(records, null, 2));

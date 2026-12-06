/**
 * WO-HF-04.3 — one semantic inference, shared by the worker and the inline path.
 *
 * Both callers get the same preprocessing, the same session options and the same
 * reduction to six grids, so a worker answer and an inline answer describe the
 * same bytes for the same job (which is what the unit tests assert).
 */
import {
  disposeTensor,
  importOrt,
  type OrtModuleLike,
  type OrtSessionLike,
  type OrtTensorLike,
} from '../optical/matteInference';
import { loadMatteWeights } from '../optical/matteModel';
import { SEMANTIC_MODEL } from './semanticModel';
import {
  prepareSemanticInput,
  semanticClassMapsFromLogits,
  type SemanticClassMaps,
  type SemanticGrid,
  type SemanticPixels,
  type SemanticSolveResult,
  type SemanticSolveStats,
} from './semanticInference';

/** The pinned runtime build, same one the subject matte uses. */
export const SEMANTIC_ORT_PATH = 'ort/1.31.1/ort.webgpu.min.mjs';

export interface SemanticSession {
  ort: OrtModuleLike;
  session: OrtSessionLike;
  provider: string;
}

export interface SemanticSessionOptions {
  ortUrl: string;
  modelUrl: string;
  cacheStorage?: { open(name: string): Promise<{ match(key: string): Promise<Response | undefined>; put(key: string, response: Response): Promise<void> }> } | null;
  onProgress?: (event: { phase: 'download' | 'verify' | 'cache'; loaded: number; total: number }) => void;
}

export async function createSemanticSession(options: SemanticSessionOptions): Promise<SemanticSession> {
  const ort = await importOrt(options.ortUrl);
  const weights = await loadMatteWeights({
    model: {
      url: options.modelUrl,
      bytes: SEMANTIC_MODEL.weights.bytes,
      sha256: SEMANTIC_MODEL.weights.sha256,
    },
    cacheStorage: options.cacheStorage ?? null,
    onProgress: (event) => {
      if (event.phase === 'cache-hit') {
        options.onProgress?.({ phase: 'cache', loaded: event.loaded, total: event.total });
        return;
      }
      if (event.phase === 'download' || event.phase === 'verify') {
        options.onProgress?.({ phase: event.phase, loaded: event.loaded, total: event.total });
      }
    },
  });
  const session = await ort.InferenceSession.create(weights, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  if (!session.outputNames.length) throw new Error('The semantic graph exposes no output');
  return { ort, session, provider: 'wasm' };
}

/** Runs one photo through the graph and returns the six grid class maps. */
export async function runSemanticInference(
  runtime: SemanticSession,
  pixels: SemanticPixels,
  grid: SemanticGrid,
): Promise<{ maps: SemanticClassMaps; stats: SemanticSolveStats }> {
  const size = SEMANTIC_MODEL.inputSize;
  const preprocessStart = now();
  const input = prepareSemanticInput(pixels, size);
  const preprocessMs = now() - preprocessStart;
  const tensor = new runtime.ort.Tensor('float32', input, [1, 3, size, size]) as unknown as OrtTensorLike;
  const inferenceStart = now();
  let outputs: Record<string, OrtTensorLike> | null = null;
  try {
    outputs = await runtime.session.run({ [runtime.session.inputNames[0]]: tensor });
    const inferenceMs = now() - inferenceStart;
    const output = outputs[runtime.session.outputNames[0]];
    const reduceStart = now();
    const maps = semanticClassMapsFromLogits(output.data, size, grid, SEMANTIC_MODEL.classCount);
    return {
      maps,
      stats: {
        preprocessMs: Math.round(preprocessMs * 10) / 10,
        inferenceMs: Math.round(inferenceMs * 10) / 10,
        reduceMs: Math.round((now() - reduceStart) * 10) / 10,
        inputSize: size,
        gridWidth: grid.width,
        gridHeight: grid.height,
        modelId: SEMANTIC_MODEL.id,
      },
    };
  } finally {
    disposeTensor(tensor);
    if (outputs) {
      for (const key of Object.keys(outputs)) disposeTensor(outputs[key]);
    }
  }
}

let inlineSession: Promise<SemanticSession> | null = null;
let inlineKey = '';

/** Inline path (no worker): one session per runtime/model pair for the page. */
export async function solveSemanticJobInline(job: {
  pixels: SemanticPixels | null;
  grid: SemanticGrid;
}): Promise<SemanticSolveResult> {
  if (!job.pixels) {
    return { ok: false, failure: 'no-pixels', maps: null, stats: null, message: 'The photo cannot be read on this device.' };
  }
  const base = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
  const ortUrl = new URL(SEMANTIC_ORT_PATH, base).href;
  const modelUrl = new URL(SEMANTIC_MODEL.weights.sameOrigin, base).href;
  const key = `${ortUrl}|${modelUrl}`;
  if (!inlineSession || inlineKey !== key) {
    inlineKey = key;
    inlineSession = createSemanticSession({ ortUrl, modelUrl });
  }
  try {
    const runtime = await inlineSession;
    const { maps, stats } = await runSemanticInference(runtime, job.pixels, job.grid);
    return { ok: true, failure: 'none', maps, stats, message: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = /memory|allocation|out of/i.test(message) ? 'out-of-memory' : 'model-unavailable';
    // A failed session is not reused: the next Retry builds a fresh one.
    inlineSession = null;
    return { ok: false, failure, maps: null, stats: null, message };
  }
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

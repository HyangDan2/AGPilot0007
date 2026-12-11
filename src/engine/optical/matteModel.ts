import { SUBJECT_MATTE_MODEL } from './subjectMatte';

export type MatteLoadPhase = 'download' | 'verify' | 'ready' | 'cache-hit';

export interface MatteLoadProgress {
  phase: MatteLoadPhase;
  loaded: number;
  total: number;
}

export type MatteModelErrorCode = 'network' | 'integrity' | 'unsupported';

export class MatteModelError extends Error {
  readonly code: MatteModelErrorCode;

  constructor(code: MatteModelErrorCode, message: string) {
    super(message);
    this.name = 'MatteModelError';
    this.code = code;
  }
}

/** Minimal Cache Storage surface so the loader stays testable outside a browser. */
export interface MatteCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

export interface MatteCacheStorageLike {
  open(name: string): Promise<MatteCache>;
}

export const MATTE_CACHE_NAME = `subject-matte-${SUBJECT_MATTE_MODEL.sha256.slice(0, 12)}`;

const hashCacheKey = (model: MatteModelRef): string => `${model.url}#sha256=${model.sha256}`;

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new MatteModelError('unsupported', 'SHA-256 verification requires WebCrypto');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export interface MatteLoadTimings {
  /** Cache Storage lookup + read of the cached graph. */
  cacheMs: number;
  /** Network download (0 on a cache hit). */
  downloadMs: number;
  /** SHA-256 digest of the graph bytes. */
  verifyMs: number;
  cacheHit: boolean;
}

interface LoadOptions {
  onProgress?: (progress: MatteLoadProgress) => void;
  /** P0.1 diagnostics: where the load time went (cache vs network vs digest). */
  onTimings?: (timings: MatteLoadTimings) => void;
  fetchImpl?: typeof fetch;
  cacheStorage?: MatteCacheStorageLike | null;
  signal?: AbortSignal;
  /** Test seam; production always uses the pinned SUBJECT_MATTE_MODEL. */
  model?: { url: string; bytes: number; sha256: string };
}

type MatteModelRef = { url: string; bytes: number; sha256: string };

async function readWithProgress(
  response: Response,
  total: number,
  onProgress?: (progress: MatteLoadProgress) => void,
): Promise<Uint8Array> {
  const body = response.body;
  if (!body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength !== total) {
      throw new MatteModelError('network', `Incomplete model download (${buffer.byteLength} of ${total} bytes)`);
    }
    return new Uint8Array(buffer);
  }
  // One preallocated buffer: the previous chunk-list + final copy held the whole
  // graph twice at peak, which is exactly the allocation a phone cannot pay for
  // (P0.1). The declared byte count is the buffer size, so a short or long body
  // can be rejected before it is copied anywhere.
  const bytes = new Uint8Array(total);
  const reader = body.getReader();
  let loaded = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (loaded + value.byteLength > total) {
        throw new MatteModelError('network', `Model is larger than the pinned ${total} bytes`);
      }
      bytes.set(value, loaded);
      loaded += value.byteLength;
      onProgress?.({ phase: 'download', loaded, total });
    }
  } finally {
    reader.releaseLock?.();
  }
  if (loaded !== total) {
    throw new MatteModelError('network', `Incomplete model download (${loaded} of ${total} bytes)`);
  }
  return bytes;
}

const VERIFIED_SHA_HEADER = 'x-agpilot-verified-sha256';

async function loadFromCache(
  model: MatteModelRef,
  cacheStorage: MatteCacheStorageLike | null | undefined,
  onProgress?: (progress: MatteLoadProgress) => void,
): Promise<{ bytes: Uint8Array; preVerified: boolean } | null> {
  if (!cacheStorage) return null;
  try {
    const cache = await cacheStorage.open(MATTE_CACHE_NAME);
    const cached = await cache.match(hashCacheKey(model));
    if (!cached) return null;
    const preVerified = cached.headers.get(VERIFIED_SHA_HEADER) === model.sha256;
    const buffer = await cached.arrayBuffer();
    onProgress?.({ phase: 'cache-hit', loaded: buffer.byteLength, total: buffer.byteLength });
    return { bytes: new Uint8Array(buffer), preVerified };
  } catch {
    return null;
  }
}

async function storeInCache(
  model: MatteModelRef,
  cacheStorage: MatteCacheStorageLike | null | undefined,
  bytes: Uint8Array,
): Promise<void> {
  if (!cacheStorage) return;
  try {
    const cache = await cacheStorage.open(MATTE_CACHE_NAME);
    // `Response` copies the bytes into its body, so the verified buffer is not
    // handed to the cache service and no extra `slice()` copy is made here.
    await cache.put(
      hashCacheKey(model),
      new Response(bytes as unknown as BodyInit, {
        status: 200,
        headers: { [VERIFIED_SHA_HEADER]: model.sha256 },
      }),
    );
  } catch {
    // Cache persistence is best effort; the verified bytes are still usable.
  }
}

/**
 * Lazy model fetch. Weights are never requested at boot: the first
 * auto-segmentation call downloads them once, verifies the pinned SHA-256, and
 * keeps them in Cache Storage for reuse.
 */
export async function loadMatteWeights(options: LoadOptions = {}): Promise<Uint8Array> {
  const {
    onProgress,
    onTimings,
    fetchImpl = globalThis.fetch,
    cacheStorage,
    signal,
    model = SUBJECT_MATTE_MODEL,
  } = options;
  const total = model.bytes;
  const timings: MatteLoadTimings = { cacheMs: 0, downloadMs: 0, verifyMs: 0, cacheHit: false };
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const cacheStart = now();
  const cached = await loadFromCache(model, cacheStorage, onProgress);
  const cacheEnd = now();
  timings.cacheMs = cacheEnd - cacheStart;
  if (cached) {
    if (cached.bytes.byteLength === total) {
      if (cached.preVerified) {
        timings.verifyMs = 0;
        timings.cacheHit = true;
        onTimings?.(timings);
        return cached.bytes;
      }
      const verifyStart = cacheEnd;
      if ((await sha256Hex(cached.bytes.buffer as ArrayBuffer)) === model.sha256) {
        timings.verifyMs = now() - verifyStart;
        timings.cacheHit = true;
        onTimings?.(timings);
        return cached.bytes;
      }
    }
    // A stale or corrupt cache entry falls through to a fresh download.
  }

  if (signal?.aborted) throw new MatteModelError('network', 'Model download cancelled');
  const downloadStart = now();
  let response: Response;
  try {
    response = await fetchImpl(model.url, { signal, cache: 'no-store' });
  } catch (error) {
    throw new MatteModelError('network', `Model download failed: ${(error as Error).message}`);
  }
  if (!response.ok) {
    throw new MatteModelError('network', `Model download failed: HTTP ${response.status}`);
  }
  // Vite/Pages SPA fallback may return index.html with HTTP 200 for a missing ONNX.
  // Treat it as an unavailable model URL, not as corrupt model weights.
  const contentType = response.headers.get('content-type') ?? '';
  if (/\btext\/html\b/i.test(contentType)) {
    throw new MatteModelError('network', `Model URL returned HTML instead of ONNX: ${model.url}`);
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > 0 && declared !== total) {
    throw new MatteModelError('network', `Model size mismatch: expected ${total}, server sent ${declared}`);
  }

  let bytes: Uint8Array;
  try {
    bytes = await readWithProgress(response, total, onProgress);
  } catch (error) {
    if (error instanceof MatteModelError) throw error;
    throw new MatteModelError('network', `Model download interrupted: ${(error as Error).message}`);
  }
  if (bytes.byteLength !== total) {
    throw new MatteModelError('network', `Incomplete model download (${bytes.byteLength} of ${total} bytes)`);
  }
  timings.downloadMs = now() - downloadStart;
  onProgress?.({ phase: 'verify', loaded: bytes.byteLength, total });
  const verifyStart = now();
  const digest = await sha256Hex(bytes.buffer as ArrayBuffer);
  timings.verifyMs = now() - verifyStart;
  if (digest !== model.sha256) {
    throw new MatteModelError('integrity', 'Model checksum mismatch; refusing to run');
  }
  await storeInCache(model, cacheStorage, bytes);
  onProgress?.({ phase: 'ready', loaded: bytes.byteLength, total });
  onTimings?.(timings);
  return bytes;
}
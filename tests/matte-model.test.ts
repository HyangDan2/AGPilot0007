import { describe, expect, it, vi } from 'vitest';
import {
  MATTE_CACHE_NAME,
  MatteModelError,
  loadMatteWeights,
  sha256Hex,
  type MatteCache,
  type MatteCacheStorageLike,
} from '../src/engine/optical/matteModel';
import type { MatteLoadProgress } from '../src/engine/optical/matteModel';

const payload = new TextEncoder().encode('subject-matte-test-payload');

const shaOf = async (bytes: Uint8Array): Promise<string> => sha256Hex(bytes.buffer as ArrayBuffer);

const modelFor = async (bytes: Uint8Array) => ({
  url: 'https://example.test/model.onnx',
  bytes: bytes.byteLength,
  sha256: await shaOf(bytes),
});

function memoryCache(initial?: Response): { storage: MatteCacheStorageLike; puts: () => number; match: ReturnType<typeof vi.fn> } {
  let stored: Response | undefined = initial;
  let puts = 0;
  const cache: MatteCache = {
    match: vi.fn(async () => stored),
    put: vi.fn(async (_key: string, response: Response) => {
      stored = response;
      puts += 1;
    }),
  };
  return {
    storage: { open: async () => cache },
    puts: () => puts,
    match: cache.match as unknown as ReturnType<typeof vi.fn>,
  };
}

describe('sha256Hex', () => {
  it('matches the NIST vector for "abc"', async () => {
    const bytes = new TextEncoder().encode('abc');
    expect(await sha256Hex(bytes.buffer as ArrayBuffer)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('loadMatteWeights', () => {
  it('downloads, verifies and caches the weights once', async () => {
    const model = await modelFor(payload);
    const fetchImpl = vi.fn(async () =>
      new Response(payload.slice(), {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      }),
    );
    const events: MatteLoadProgress[] = [];
    const cache = memoryCache();

    const bytes = await loadMatteWeights({
      model,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cacheStorage: cache.storage,
      onProgress: (event) => events.push({ ...event }),
    });

    expect(Array.from(bytes)).toEqual(Array.from(payload));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(cache.puts()).toBe(1);
    expect(events.map((event) => event.phase)).toEqual(['download', 'verify', 'ready']);
    expect(events[0]).toEqual({ phase: 'download', loaded: payload.byteLength, total: payload.byteLength });
  });

  it('reuses a verified cache entry without touching the network', async () => {
    const model = await modelFor(payload);
    const cached = new Response(payload.slice(), { status: 200 });
    const cache = memoryCache(cached);
    const fetchImpl = vi.fn();

    const bytes = await loadMatteWeights({
      model,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cacheStorage: cache.storage,
    });

    expect(Array.from(bytes)).toEqual(Array.from(payload));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(cache.match).toHaveBeenCalledWith(`${model.url}#sha256=${model.sha256}`);
  });

  it('ignores a corrupt cache entry and re-downloads', async () => {
    const model = await modelFor(payload);
    const cache = memoryCache(new Response(new TextEncoder().encode('corrupt'), { status: 200 }));
    const fetchImpl = vi.fn(async () =>
      new Response(payload.slice(), { status: 200, headers: { 'content-length': String(payload.byteLength) } }),
    );

    const bytes = await loadMatteWeights({
      model,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cacheStorage: cache.storage,
    });

    expect(Array.from(bytes)).toEqual(Array.from(payload));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses weights that fail the pinned checksum', async () => {
    const model = { ...(await modelFor(payload)), sha256: '0'.repeat(64) };
    const cache = memoryCache();
    const fetchImpl = async () =>
      new Response(payload.slice(), { status: 200, headers: { 'content-length': String(payload.byteLength) } });

    await expect(
      loadMatteWeights({ model, fetchImpl: fetchImpl as unknown as typeof fetch, cacheStorage: cache.storage }),
    ).rejects.toMatchObject({ code: 'integrity' });
    expect(cache.puts()).toBe(0);
  });

  it('surfaces network and size errors with codes', async () => {
    const model = await modelFor(payload);
    const rejecting = vi.fn(async () => {
      throw new Error('offline');
    });
    await expect(
      loadMatteWeights({ model, fetchImpl: rejecting as unknown as typeof fetch }),
    ).rejects.toMatchObject({ code: 'network' });

    const shortBody = async () =>
      new Response(payload.slice(), { status: 200, headers: { 'content-length': String(payload.byteLength + 10) } });
    await expect(
      loadMatteWeights({ model, fetchImpl: shortBody as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(MatteModelError);
  });

  it('classifies SPA HTML fallback as a missing model even without content-length', async () => {
    const model = await modelFor(payload);
    const fetchImpl = async () => new Response('<html>app</html>', {
      status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    await expect(loadMatteWeights({ model, fetchImpl: fetchImpl as typeof fetch }))
      .rejects.toMatchObject({ code: 'network', message: expect.stringContaining('returned HTML') });
  });

  it('classifies a truncated streamed model as network failure before hash verification', async () => {
    const model = await modelFor(payload);
    const fetchImpl = async () => new Response(payload.slice(0, 3), { status: 200 });
    await expect(loadMatteWeights({ model, fetchImpl: fetchImpl as typeof fetch }))
      .rejects.toMatchObject({ code: 'network' });
  });

  it('does not start a download after cancellation', async () => {
    const model = await modelFor(payload);
    const fetchImpl = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(
      loadMatteWeights({ model, fetchImpl: fetchImpl as unknown as typeof fetch, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'network' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('names a cache bucket tied to the pinned hash prefix', () => {
    expect(MATTE_CACHE_NAME).toMatch(/^subject-matte-cdcc278ab170$/);
  });
});
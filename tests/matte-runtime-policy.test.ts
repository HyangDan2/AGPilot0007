import { afterEach, describe, expect, it } from 'vitest';
import {
  MATTE_MODEL_ID_512_FP16,
  MATTE_MODEL_ID_512_FP32,
  MATTE_MODEL_ID_BALANCED,
  MATTE_MODEL_ID_LITE,
  MATTE_MOBILE_MODEL_KEY,
  defaultMatteModelIdFor,
  desktopQualityCandidate,
  evaluateMatteModels,
  matteRuntimeLabel,
  matteRuntimeModeOverride,
  parseMatteRuntimeMode,
  planMatteRuntime,
  resolveSelectableMatteCandidate,
} from '../src/engine/optical/matteRuntimePolicy';

/**
 * P0.1 item 9 — model path per device.
 *
 * Desktop keeps the shipped WO-HF-01.2 chain exactly (512 FP16 → 512 FP32 →
 * U2-Netp 320). A phone-class device builds U2-Netp 320 on the WASM provider
 * (4.4 MB, no WebGPU arena); the 512 graph stays reachable only through the
 * `quality` UAT override.
 */

afterEach(() => {
  try {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  } catch {
    // ignore
  }
});

describe('planMatteRuntime', () => {
  it('keeps the desktop chain unchanged (512 fp16 → 512 fp32 → U2-Netp)', () => {
    const fp16 = planMatteRuntime({ mobile: false, hasShaderF16: true });
    expect(fp16.candidates.map((candidate) => candidate.id)).toEqual([
      MATTE_MODEL_ID_512_FP16,
      MATTE_MODEL_ID_LITE,
    ]);
    expect(fp16.candidates[0]).toMatchObject({ provider: 'webgpu' });
    expect(fp16.candidates[1]).toMatchObject({ provider: 'wasm' });
    expect(fp16.expectedModelId).toBe(MATTE_MODEL_ID_512_FP16);

    const fp32 = planMatteRuntime({ mobile: false, hasShaderF16: false });
    expect(fp32.candidates[0]).toMatchObject({ id: MATTE_MODEL_ID_512_FP32, provider: 'webgpu' });
    expect(fp32.expectedModelId).toBe(MATTE_MODEL_ID_512_FP32);
  });

  it('never lets the mobile override change the desktop policy', () => {
    const forced = planMatteRuntime({ mobile: false, hasShaderF16: true, mode: 'lite' });
    expect(forced.candidates[0].id).toBe(MATTE_MODEL_ID_512_FP16);
    expect(forced.expectedModelId).toBe(MATTE_MODEL_ID_512_FP16);
  });

  it('builds U2-Netp on WASM only on a phone-class device by default', () => {
    for (const mode of ['auto', 'lite'] as const) {
      const plan = planMatteRuntime({ mobile: true, hasShaderF16: true, mode });
      expect(plan.candidates).toEqual([{ id: MATTE_MODEL_ID_LITE, provider: 'wasm' }]);
      expect(plan.expectedModelId).toBe(MATTE_MODEL_ID_LITE);
      // No WebGPU candidate means the worker never asks for an adapter.
      expect(plan.candidates.some((candidate) => candidate.provider === 'webgpu')).toBe(false);
    }
  });

  it('puts the 512 graph first only under the explicit `quality` override', () => {
    const plan = planMatteRuntime({ mobile: true, hasShaderF16: true, mode: 'quality' });
    expect(plan.candidates.map((candidate) => candidate.id)).toEqual([
      MATTE_MODEL_ID_512_FP16,
      MATTE_MODEL_ID_LITE,
    ]);
    const withoutF16 = planMatteRuntime({ mobile: true, hasShaderF16: false, mode: 'quality' });
    expect(withoutF16.candidates[0].id).toBe(MATTE_MODEL_ID_512_FP32);
  });

  it('describes the lite candidate with its real weight size', () => {
    expect(matteRuntimeLabel({ id: MATTE_MODEL_ID_LITE, provider: 'wasm' })).toMatch(/4 MB/);
    expect(desktopQualityCandidate(true).id).toBe(MATTE_MODEL_ID_512_FP16);
    expect(desktopQualityCandidate(false).id).toBe(MATTE_MODEL_ID_512_FP32);
  });
});

describe('runtime override parsing', () => {
  it('accepts only the two documented values', () => {
    expect(parseMatteRuntimeMode('quality')).toBe('quality');
    expect(parseMatteRuntimeMode('lite')).toBe('lite');
    expect(parseMatteRuntimeMode('webgpu')).toBe('auto');
    expect(parseMatteRuntimeMode(null)).toBe('auto');
    expect(parseMatteRuntimeMode(undefined)).toBe('auto');
  });

  it('reads the override from localStorage and defaults to auto', () => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    };
    expect(matteRuntimeModeOverride()).toBe('auto');
    store.set(MATTE_MOBILE_MODEL_KEY, 'quality');
    expect(matteRuntimeModeOverride()).toBe('quality');
    store.set(MATTE_MOBILE_MODEL_KEY, 'nonsense');
    expect(matteRuntimeModeOverride()).toBe('auto');
  });
});

describe('evaluateMatteModels capability gating', () => {
  it('defaults mobile to U2-Netp and keeps the existing explicit MODNet option', () => {
    const options = evaluateMatteModels({ mobile: true, hasWebGpu: true, hasShaderF16: true });
    const lite = options.find((o) => o.id === MATTE_MODEL_ID_LITE)!;
    const balanced = options.find((o) => o.id === MATTE_MODEL_ID_BALANCED)!;
    const quality = options.find((o) => o.id === MATTE_MODEL_ID_512_FP16)!;

    expect(lite.enabled).toBe(true);
    expect(balanced.enabled).toBe(true);
    expect(lite.recommended).toBe(true);
    expect(balanced.recommended).toBe(false);
    expect(quality.enabled).toBe(false);
    expect(quality.disabledReason).toMatch(/mobile/i);

    expect(defaultMatteModelIdFor({ mobile: true, hasWebGpu: true, hasShaderF16: true })).toBe(
      MATTE_MODEL_ID_LITE,
    );
    // Keep the mobile fallback even when a caller requests unavailable BiRefNet.
    expect(
      resolveSelectableMatteCandidate({ mobile: true, hasWebGpu: true, hasShaderF16: true }, MATTE_MODEL_ID_512_FP16),
    ).toEqual({ id: MATTE_MODEL_ID_LITE, provider: 'wasm' });
  });

  it('enables all 3 models on desktop with WebGPU + shader-f16 and recommends BiRefNet 512', () => {
    const env = { mobile: false, hasWebGpu: true, hasShaderF16: true };
    const options = evaluateMatteModels(env);
    expect(options.every((o) => o.enabled)).toBe(true);
    expect(defaultMatteModelIdFor(env)).toBe(MATTE_MODEL_ID_512_FP16);
    expect(resolveSelectableMatteCandidate(env, MATTE_MODEL_ID_BALANCED)).toEqual({
      id: MATTE_MODEL_ID_BALANCED,
      provider: 'wasm',
    });
  });

  it('disables BiRefNet 512 on desktop without WebGPU or shader-f16 and recommends MODNet 512', () => {
    const noGpu = evaluateMatteModels({ mobile: false, hasWebGpu: false, hasShaderF16: false });
    expect(noGpu.find((o) => o.id === MATTE_MODEL_ID_512_FP16)?.enabled).toBe(false);
    expect(noGpu.find((o) => o.id === MATTE_MODEL_ID_512_FP16)?.disabledReason).toMatch(/WebGPU/);
    expect(defaultMatteModelIdFor({ mobile: false, hasWebGpu: false, hasShaderF16: false })).toBe(
      MATTE_MODEL_ID_BALANCED,
    );

    const noF16 = evaluateMatteModels({ mobile: false, hasWebGpu: true, hasShaderF16: false });
    expect(noF16.find((o) => o.id === MATTE_MODEL_ID_512_FP16)?.enabled).toBe(false);
    expect(noF16.find((o) => o.id === MATTE_MODEL_ID_512_FP16)?.disabledReason).toMatch(/shader-f16/);
  });
});

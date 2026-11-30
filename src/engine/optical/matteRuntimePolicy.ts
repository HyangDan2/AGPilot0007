import { findMatteModel, resolveMatteModel, type MatteModelSpec } from './matteModels';
import { SUBJECT_MATTE_MODEL } from './subjectMatte';

/**
 * P0.1 — which matte model a device is allowed to build, in what order.
 *
 * The desktop chain is the shipped WO-HF-01.2 policy and must not change:
 *
 *   1. 512 FP16 (`birefnet-lite-512-fp16`, the shipped checkpoint) on `shader-f16`
 *   2. 512 FP32 (`birefnet-lite-512-fp32-compat`) when the adapter has no fp16
 *   3. U2-Netp 320 on WASM if neither 512 graph builds
 *
 * A phone-class device gets a different first choice. The 512 graphs are
 * 17,490-node BiRefNet exports: 94 MB (fp16) / 192 MB (fp32) of weights, and the
 * HF-01.2 measurement round could not even build the decoder's activation
 * buffers for 512 inside a 2 GB process (`std::bad_alloc`). iOS WebKit enforces
 * its own cap by killing the tab, and it does not return a killed tab's memory
 * to a worker that was terminated a moment earlier — which is exactly why the
 * second `Auto subject` press of the P0 hotfix crashed: terminate, then build
 * the same 0.3–0.6 GB arena again next to the one WebKit had not reclaimed yet.
 *
 * So on mobile the default is U2-Netp 320 (4.4 MB weights, opset 11, 320² grid)
 * on the WASM execution provider: a ~1/20th weight download, no WebGPU device
 * and no shader compilation, and a working-set small enough that keeping one
 * session alive for the next photo is cheaper than rebuilding it.
 *
 * The 512 WebGPU path stays reachable on a phone for UAT comparison only, via
 * `agpilot0007.matte.mobileModel=quality` (`matteRuntimeModeOverride`), and is
 * never the default. Quality parity is measured in
 * `docs/qa/p01-mobile-repeated-inference/README.md`.
 */

export type MatteProvider = 'webgpu' | 'wasm';
export type MatteDeviceClass = 'mobile' | 'desktop';
/** `auto` = device policy, `lite` = U2-Netp first, `quality` = 512 chain first. */
export type MatteRuntimeMode = 'auto' | 'lite' | 'quality';

export interface MatteRuntimeCandidate {
  /** Registry id (`MATTE_MODEL_SPECS`). */
  id: string;
  provider: MatteProvider;
}

export interface MatteRuntimePlan {
  device: MatteDeviceClass;
  mode: MatteRuntimeMode;
  candidates: MatteRuntimeCandidate[];
  /** Why this order was chosen (shown in the panel's diagnostics). */
  reason: string;
  /** Which spec id a cached result must have been produced by. */
  expectedModelId: string;
}

export const MATTE_MODEL_ID_512_FP16 = SUBJECT_MATTE_MODEL.id;
export const MATTE_MODEL_ID_512_FP32 = 'birefnet-lite-512-fp32-compat';
export const MATTE_MODEL_ID_LITE = 'u2netp-320-fp32-compat';

/** localStorage key for the UAT-only mobile override. */
export const MATTE_MOBILE_MODEL_KEY = 'agpilot0007.matte.mobileModel';

export function parseMatteRuntimeMode(value: unknown): MatteRuntimeMode {
  return value === 'lite' || value === 'quality' ? value : 'auto';
}

/** Reads the UAT override; returns `auto` outside a browser or on a bad value. */
export function matteRuntimeModeOverride(): MatteRuntimeMode {
  try {
    return parseMatteRuntimeMode(globalThis.localStorage?.getItem(MATTE_MOBILE_MODEL_KEY));
  } catch {
    return 'auto';
  }
}

/** The 512 graph an adapter may run, given whether it can execute fp16 weights. */
export function desktopQualityCandidate(hasShaderF16: boolean): MatteRuntimeCandidate {
  return {
    id: hasShaderF16 ? MATTE_MODEL_ID_512_FP16 : MATTE_MODEL_ID_512_FP32,
    provider: 'webgpu',
  };
}

const LITE_CANDIDATE: MatteRuntimeCandidate = { id: MATTE_MODEL_ID_LITE, provider: 'wasm' };

/**
 * Ordered candidate chain for this device. Pure: the worker asks it once per
 * `initialize()` and walks the chain until a session qualifies (create +
 * warmup + one inference tensor path).
 */
export function planMatteRuntime(input: {
  mobile: boolean;
  /** Only consulted for a 512 candidate; mobile `auto` never probes WebGPU. */
  hasShaderF16?: boolean;
  mode?: MatteRuntimeMode;
}): MatteRuntimePlan {
  const mode = input.mode ?? 'auto';
  const hasShaderF16 = input.hasShaderF16 === true;
  if (!input.mobile) {
    // Desktop policy — unchanged from WO-HF-01.2, whatever the override says.
    return {
      device: 'desktop',
      mode,
      candidates: [desktopQualityCandidate(hasShaderF16), LITE_CANDIDATE],
      reason: 'Desktop: 512 graph on WebGPU, U2-Netp on WASM as the last resort',
      expectedModelId: desktopQualityCandidate(hasShaderF16).id,
    };
  }
  if (mode === 'quality') {
    const quality = desktopQualityCandidate(hasShaderF16);
    return {
      device: 'mobile',
      mode,
      candidates: [quality, LITE_CANDIDATE],
      reason: 'Mobile UAT override (`quality`): 512 WebGPU first — crash risk, comparison only',
      expectedModelId: quality.id,
    };
  }
  return {
    device: 'mobile',
    mode,
    candidates: [LITE_CANDIDATE],
    reason: 'Mobile: U2-Netp 320 on WASM (4.4 MB, no WebGPU arena) — crash-safe default',
    expectedModelId: LITE_CANDIDATE.id,
  };
}

/** Registry spec for a candidate, or null when the id is not loadable. */
export function candidateSpec(candidate: MatteRuntimeCandidate): MatteModelSpec | null {
  try {
    return resolveMatteModel(candidate.id);
  } catch {
    return findMatteModel(candidate.id);
  }
}

export function matteRuntimeLabel(candidate: MatteRuntimeCandidate): string {
  const spec = candidateSpec(candidate);
  const megabytes = spec ? Math.round(spec.weights.bytes / (1024 * 1024)) : 0;
  return `${spec?.label ?? candidate.id} · ${candidate.provider.toUpperCase()} · ${megabytes} MB`;
}

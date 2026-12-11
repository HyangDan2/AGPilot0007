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
export const MATTE_MODEL_ID_BALANCED = 'modnet-512-fp16';
export const MATTE_MODEL_ID_LITE = 'u2netp-320-fp32-compat';

export interface MatteEnvironment {
  mobile: boolean;
  hasWebGpu: boolean;
  hasShaderF16: boolean;
  deviceMemoryGB?: number;
}

export interface MatteModelOption {
  id: string;
  label: string;
  shortLabel: string;
  tier: 'lite' | 'balanced' | 'quality';
  provider: MatteProvider;
  megabytes: number;
  inputSize: number;
  enabled: boolean;
  recommended: boolean;
  disabledReason?: string;
}

/**
 * Capability gate for the model selector dropdown.
 *
 * Only bundled same-origin models are exposed so a user never triggers an
 * accidental 192–224 MB remote download. Models that cannot run safely on the
 * current device (e.g. BiRefNet 512 on mobile or without WebGPU shader-f16)
 * stay visible as disabled entries with an explicit reason.
 */
export function evaluateMatteModels(env: MatteEnvironment): MatteModelOption[] {
  const canRunQuality = !env.mobile && env.hasWebGpu && env.hasShaderF16;
  const qualityDisabledReason = env.mobile
    ? 'Disabled on mobile (memory limit)'
    : !env.hasWebGpu
      ? 'Requires WebGPU'
      : !env.hasShaderF16
        ? 'Requires WebGPU shader-f16'
        : undefined;

  const liteSpec = resolveMatteModel(MATTE_MODEL_ID_LITE);
  const balancedSpec = resolveMatteModel(MATTE_MODEL_ID_BALANCED);
  const qualitySpec = resolveMatteModel(MATTE_MODEL_ID_512_FP16);

  return [
    {
      id: liteSpec.id,
      label: 'Fast · U2-Netp 320 (4 MB · CPU/WASM)',
      shortLabel: 'U2-Netp 320',
      tier: 'lite',
      provider: 'wasm',
      megabytes: Math.round(liteSpec.weights.bytes / (1024 * 1024)),
      inputSize: liteSpec.inputSize,
      enabled: true,
      recommended: env.mobile,
    },
    {
      id: balancedSpec.id,
      label: 'Balanced · MODNet 512 (12 MB · CPU/WASM)',
      shortLabel: 'MODNet 512',
      tier: 'balanced',
      provider: 'wasm',
      megabytes: Math.round(balancedSpec.weights.bytes / (1024 * 1024)),
      inputSize: balancedSpec.inputSize,
      enabled: true,
      recommended: !env.mobile && !canRunQuality,
    },
    {
      id: qualitySpec.id,
      label: 'Quality · BiRefNet 512 (94 MB · WebGPU)',
      shortLabel: 'BiRefNet 512',
      tier: 'quality',
      provider: 'webgpu',
      megabytes: Math.round(qualitySpec.weights.bytes / (1024 * 1024)),
      inputSize: qualitySpec.inputSize,
      enabled: canRunQuality,
      recommended: canRunQuality,
      disabledReason: qualityDisabledReason,
    },
  ];
}

export function defaultMatteModelIdFor(env: MatteEnvironment): string {
  const options = evaluateMatteModels(env);
  return options.find((opt) => opt.recommended && opt.enabled)?.id ?? MATTE_MODEL_ID_LITE;
}

export function resolveSelectableMatteCandidate(
  env: MatteEnvironment,
  requestedId?: string | null,
): MatteRuntimeCandidate {
  const options = evaluateMatteModels(env);
  if (requestedId) {
    const matched = options.find((opt) => opt.id === requestedId && opt.enabled);
    if (matched) return { id: matched.id, provider: matched.provider };
  }
  const fallback = options.find((opt) => opt.recommended && opt.enabled) ?? options[0];
  return { id: fallback.id, provider: fallback.provider };
}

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

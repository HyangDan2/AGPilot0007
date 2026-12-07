/**
 * WO-HF-05 · FIX-04 — export readiness gate for local masks.
 *
 * A mask can be *pending* (an Object cut or the scene labels are still being
 * computed), *failed* (the solve ended without coverage) or *unavailable* (a
 * Subject source whose matte does not exist). The exporter used to render
 * whatever the compiled grid held at that instant, which meant an in-flight or
 * failed mask quietly disappeared from the output: the PNG looked like the
 * effect was never there, and nothing said why.
 *
 * This module answers one question — "may this state be exported, and if not,
 * what exactly is missing?" — and the Export dialog waits for pending work or
 * blocks with the named layers. It is pure over the compiled state so the rule
 * can be unit-tested without a browser, canvas or model.
 */
import type { CompiledMaskLayer, CompiledMaskLayerState } from './maskLayerRaster';
import type { MatteStatus } from '../../stores/maskUiStore';

export type MaskExportBlockerReason =
  | 'object-pending'
  | 'semantic-pending'
  | 'object-failed'
  | 'semantic-failed'
  | 'matte-pending'
  | 'matte-missing';

export interface MaskExportBlocker {
  layerId: string;
  name: string;
  reason: MaskExportBlockerReason;
  /** Human sentence for the dialog. */
  detail: string;
}

export interface MaskExportReadiness {
  /** The export may render now. */
  ready: boolean;
  /** At least one blocker is still working; waiting can resolve it. */
  pending: boolean;
  blockers: MaskExportBlocker[];
  /** One sentence naming every layer that blocks the export. */
  message: string | null;
}

const list = (values: string[]): string => values.join(', ');

/** One compiled layer's blockers, in the order the user should hear them. */
export function layerExportBlockers(
  layer: CompiledMaskLayer,
  matteStatus: MatteStatus,
): MaskExportBlocker[] {
  if (!layer.enabled) return [];
  const blockers: MaskExportBlocker[] = [];
  if (layer.matteMissing) {
    // The subject matte is the layer's only source of coverage. "Still
    // computing" is waitable; "no matte at all" is a decision the user has to
    // make (generate it, or disable the layer).
    const waiting = matteStatus === 'loading' || matteStatus === 'running';
    blockers.push({
      layerId: layer.id,
      name: layer.name,
      reason: waiting ? 'matte-pending' : 'matte-missing',
      detail: waiting
        ? `“${layer.name}” is waiting for the subject matte to finish.`
        : `“${layer.name}” selects the subject, but this photo has no subject matte. Generate it, or disable the layer.`,
    });
  }
  if (layer.objectPending) {
    blockers.push({
      layerId: layer.id,
      name: layer.name,
      reason: 'object-pending',
      detail: `“${layer.name}” is still cutting the object.`,
    });
  }
  if (layer.objectFailed) {
    blockers.push({
      layerId: layer.id,
      name: layer.name,
      reason: 'object-failed',
      detail: `“${layer.name}” could not cut its object (${layer.objectFailure}). Retry the cut, or remove the layer.`,
    });
  }
  if (layer.semanticPending) {
    blockers.push({
      layerId: layer.id,
      name: layer.name,
      reason: 'semantic-pending',
      detail: `“${layer.name}” is waiting for the scene labels.`,
    });
  }
  if (layer.semanticFailed) {
    blockers.push({
      layerId: layer.id,
      name: layer.name,
      reason: 'semantic-failed',
      detail: `“${layer.name}” could not read the scene labels (${layer.semanticFailure}). Retry, or remove the layer.`,
    });
  }
  return blockers;
}

export function evaluateMaskExportReadiness(
  compiled: CompiledMaskLayerState | null,
  matteStatus: MatteStatus = 'idle',
): MaskExportReadiness {
  if (!compiled || !compiled.enabled || compiled.layers.length === 0) {
    return { ready: true, pending: false, blockers: [], message: null };
  }
  const blockers = compiled.layers.flatMap((layer) => layerExportBlockers(layer, matteStatus));
  if (blockers.length === 0) return { ready: true, pending: false, blockers: [], message: null };
  const pending = blockers.some(
    (blocker) =>
      blocker.reason === 'object-pending' ||
      blocker.reason === 'semantic-pending' ||
      blocker.reason === 'matte-pending',
  );
  const names = list([...new Set(blockers.map((blocker) => blocker.name))]);
  const message = pending
    ? `Mask analysis is not finished for ${names}. Export waits for it to complete.`
    : `Export was blocked because ${names} cannot be rendered. ${blockers.map((blocker) => blocker.detail).join(' ')}`;
  return { ready: false, pending, blockers, message };
}

export interface AwaitMaskExportOptions {
  /** Compiles (or returns) the current mask state. Called once per poll. */
  read: () => { compiled: CompiledMaskLayerState | null; matteStatus: MatteStatus };
  signal?: AbortSignal;
  /** Pending work longer than this is reported as a failure, not a wait. */
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls the compiled state until nothing is pending, the timeout expires or the
 * export is cancelled. Failed or unavailable masks return immediately: no
 * amount of waiting makes them renderable.
 */
export async function awaitMaskExportReadiness(
  options: AwaitMaskExportOptions,
): Promise<MaskExportReadiness> {
  const timeoutMs = options.timeoutMs ?? 45000;
  const intervalMs = options.intervalMs ?? 250;
  const sleep = options.sleep ?? defaultSleep;
  const started = Date.now();
  for (;;) {
    if (options.signal?.aborted) {
      throw Object.assign(new Error('Export cancelled'), { name: 'AbortError' });
    }
    const { compiled, matteStatus } = options.read();
    const readiness = evaluateMaskExportReadiness(compiled, matteStatus);
    if (readiness.ready) return readiness;
    if (!readiness.pending) return readiness;
    if (Date.now() - started >= timeoutMs) {
      return {
        ...readiness,
        ready: false,
        pending: false,
        message: `Mask analysis did not finish within ${Math.round(timeoutMs / 1000)} s. ${readiness.message ?? ''}`.trim(),
      };
    }
    await sleep(intervalMs);
  }
}

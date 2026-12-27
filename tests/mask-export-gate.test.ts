/**
 * WO-HF-05 · FIX-04 — Export readiness gate.
 *
 * The exporter must not silently drop an active mask because its analysis was
 * still running (or had failed). These pin the classification and the waiting
 * loop the Export dialog uses.
 */
import { describe, expect, it, vi } from 'vitest';
import type { CompiledMaskLayer, CompiledMaskLayerState } from '../src/engine/local/maskLayerRaster';
import {
  awaitMaskExportReadiness,
  evaluateMaskExportReadiness,
} from '../src/engine/local/maskExportGate';

const layer = (patch: Partial<CompiledMaskLayer> = {}): CompiledMaskLayer => ({
  id: 'layer-1',
  name: 'Sky',
  revision: 1,
  adjustmentRevision: 1,
  opacity: 1,
  enabled: true,
  adjustment: {},
  alpha: { width: 4, height: 4, data: new Float32Array(16) },
  coverage: 0.25,
  alphaKey: 'alpha-1',
  matteMissing: false,
  objectPending: false,
  objectFailed: false,
  objectFailure: 'none',
  objectKey: null,
  semanticPending: false,
  semanticFailed: false,
  semanticFailure: 'none',
  semanticKey: null,
  ...patch,
});

const compiled = (layers: CompiledMaskLayer[]): CompiledMaskLayerState => ({
  enabled: true,
  layers,
  grid: { width: 4, height: 4 },
  photoKey: 'photo',
  projectionKey: 'identity',
  matteVersion: 1,
  alphaIdentity: 'identity',
});

describe('mask export readiness (FIX-04)', () => {
  it('is ready with no masks, disabled masks or fully solved masks', () => {
    expect(evaluateMaskExportReadiness(null).ready).toBe(true);
    expect(evaluateMaskExportReadiness({ ...compiled([layer()]), enabled: false }).ready).toBe(true);
    expect(evaluateMaskExportReadiness(compiled([layer()])).ready).toBe(true);
    expect(evaluateMaskExportReadiness(compiled([layer({ enabled: false, semanticPending: true })])).ready).toBe(true);
  });

  it('waits while a semantic or object solve is pending and names the layer', () => {
    const pendingSemantic = evaluateMaskExportReadiness(compiled([layer({ semanticPending: true })]));
    expect(pendingSemantic.ready).toBe(false);
    expect(pendingSemantic.pending).toBe(true);
    expect(pendingSemantic.message).toContain('Sky');
    const pendingObject = evaluateMaskExportReadiness(compiled([layer({ objectPending: true })]));
    expect(pendingObject.pending).toBe(true);
  });

  it('blocks (does not wait) for a failed solve', () => {
    const failed = evaluateMaskExportReadiness(
      compiled([layer({ semanticFailed: true, semanticFailure: 'out-of-memory' })]),
    );
    expect(failed.ready).toBe(false);
    expect(failed.pending).toBe(false);
    expect(failed.message).toContain('Sky');
    expect(failed.message).toContain('out-of-memory');
  });

  it('treats a Subject layer with no matte as a blocker, and as waitable while it computes', () => {
    const missing = evaluateMaskExportReadiness(compiled([layer({ matteMissing: true })]), 'idle');
    expect(missing.ready).toBe(false);
    expect(missing.pending).toBe(false);
    expect(missing.blockers[0].reason).toBe('matte-missing');
    const computing = evaluateMaskExportReadiness(compiled([layer({ matteMissing: true })]), 'running');
    expect(computing.pending).toBe(true);
    expect(computing.blockers[0].reason).toBe('matte-pending');
  });
});

describe('awaitMaskExportReadiness (FIX-04)', () => {
  it('waits for pending work and returns when it is ready', async () => {
    const states = [compiled([layer({ semanticPending: true })]), compiled([layer({ semanticPending: true })]), compiled([layer()])];
    let index = 0;
    const sleep = vi.fn(async () => undefined);
    const readiness = await awaitMaskExportReadiness({
      read: () => ({ compiled: states[Math.min(index++, states.length - 1)], matteStatus: 'idle' }),
      sleep,
      intervalMs: 1,
    });
    expect(readiness.ready).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('returns a failed mask immediately', async () => {
    const sleep = vi.fn(async () => undefined);
    const readiness = await awaitMaskExportReadiness({
      read: () => ({ compiled: compiled([layer({ objectFailed: true })]), matteStatus: 'idle' }),
      sleep,
    });
    expect(readiness.ready).toBe(false);
    expect(readiness.pending).toBe(false);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops waiting at the timeout and reports it as a failure', async () => {
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const readiness = await awaitMaskExportReadiness({
        read: () => ({ compiled: compiled([layer({ semanticPending: true })]), matteStatus: 'idle' }),
        timeoutMs: 100,
        intervalMs: 10,
        sleep: async (ms) => {
          now += ms;
        },
      });
      expect(readiness.ready).toBe(false);
      expect(readiness.pending).toBe(false);
      expect(readiness.message).toContain('did not finish');
    } finally {
      Date.now = realNow;
    }
  });

  it('aborts with AbortError when the export is cancelled', async () => {
    const controller = new AbortController();
    const pending = awaitMaskExportReadiness({
      read: () => ({ compiled: compiled([layer({ semanticPending: true })]), matteStatus: 'idle' }),
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

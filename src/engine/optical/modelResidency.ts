/**
 * WO-HF-02 · WO-04 — single-resident model policy.
 *
 * The subject matte model (BiRefNet 512 / U2-Netp 320) and the depth model
 * (Depth Anything V2 Small) must not hold sessions at the same time. Each is a
 * few hundred MB of weights, kernels and WASM/GPU arenas; the iOS crash class
 * WO-01 fixed was exactly "build a second session next to memory the browser has
 * not reclaimed yet". So the product runs them sequentially:
 *
 *   Auto subject → (release depth) → matte inference → alpha cached
 *   Depth analysis → (release matte) → depth inference → field cached
 *
 * This module is the bookkeeping behind that rule: every model owner registers
 * how it releases its session, and `claim(owner)` releases every *other* live
 * owner before the claimant builds anything. It is pure and injectable so the
 * ordering can be unit-tested without a browser or a real ONNX session.
 */

export type ModelOwner = 'matte' | 'depth';

export interface ResidencyParticipant {
  /** Drops this owner's session; resolves once the memory is handed back. */
  release: (reason: 'residency') => Promise<void>;
  /** True while a session (not just a worker) is alive. */
  holds: () => boolean;
}

export interface ClaimResult {
  /** Owners whose sessions were released to make room, in release order. */
  released: ModelOwner[];
  /** Wall time spent releasing (ms). */
  releasedMs: number;
}

export class ModelResidency {
  private readonly participants = new Map<ModelOwner, ResidencyParticipant>();
  private readonly order: ModelOwner[] = [];

  register(owner: ModelOwner, participant: ResidencyParticipant): () => void {
    this.participants.set(owner, participant);
    if (!this.order.includes(owner)) this.order.push(owner);
    return () => {
      if (this.participants.get(owner) === participant) this.participants.delete(owner);
    };
  }

  /** Owners that currently hold a session. */
  holders(): ModelOwner[] {
    const holders: ModelOwner[] = [];
    for (const [owner, participant] of this.participants) {
      if (participant.holds()) holders.push(owner);
    }
    return holders;
  }

  /**
   * Releases every other owner's session before `owner` may build one.
   *
   * Sequential by construction: each release is awaited, so the claimant never
   * starts allocating while the previous model's arena is still being freed.
   * A release that throws is logged and does not block the claim — a stuck
   * teardown must not make the feature unusable — but it is reported so the
   * caller can surface it in diagnostics.
   */
  async claim(owner: ModelOwner): Promise<ClaimResult> {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const released: ModelOwner[] = [];
    for (const candidate of this.order) {
      if (candidate === owner) continue;
      const participant = this.participants.get(candidate);
      if (!participant || !participant.holds()) continue;
      try {
        await participant.release('residency');
      } catch (error) {
        console.warn(`[Model residency] releasing ${candidate} failed:`, (error as Error)?.message ?? error);
      }
      released.push(candidate);
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return { released, releasedMs: now - started };
  }

  /** Test seam: drop registrations. */
  reset(): void {
    this.participants.clear();
    this.order.length = 0;
  }
}

let shared: ModelResidency | null = null;

export function getModelResidency(): ModelResidency {
  shared ??= new ModelResidency();
  return shared;
}

/** Test seam: replace the shared coordinator. */
export function resetModelResidency(): void {
  shared?.reset();
  shared = null;
}

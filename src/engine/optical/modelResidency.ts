/**
 * WO-HF-02 · WO-04 / WO-HF-05 · FIX-02 — single-resident model policy.
 *
 * Three on-device graphs share the tab's memory budget:
 *
 *   - the subject matte model (BiRefNet 512 / U2-Netp 320),
 *   - the depth model (Depth Anything V2 Small),
 *   - the semantic model (PP-MobileSeg-Base ADE20K).
 *
 * Each is a few hundred MB of weights, kernels and WASM/GPU arenas; the iOS
 * crash class WO-01 fixed was exactly "build a second session next to memory the
 * browser has not reclaimed yet". So the product runs them sequentially:
 *
 *   Auto subject   → (release depth + semantic) → matte inference  → alpha cached
 *   Depth analysis → (release matte + semantic) → depth inference  → field cached
 *   Semantic mask  → (release matte + depth)    → class maps        → maps cached
 *
 * FIX-02 changed two things in this bookkeeping:
 *
 *  1. All three owners register here, so no feature can build a session behind
 *     the policy's back.
 *  2. A release that fails is *not* treated as done. `claim()` reports it in
 *     `failed` and sets `ok: false`; the caller must not load its model then,
 *     because the previous arena may still be resident. The old behaviour
 *     (swallow the error, load anyway) is what this correction removes.
 *
 * It stays pure and injectable so the ordering and failure rules can be unit
 * tested without a browser or a real ONNX session.
 */

export type ModelOwner = 'matte' | 'depth' | 'semantic';

export const MODEL_OWNERS: readonly ModelOwner[] = ['matte', 'depth', 'semantic'];

export interface ReleaseOutcome {
  ok: boolean;
  message?: string;
}

export interface ResidencyParticipant {
  /**
   * Drops this owner's session; resolves once the memory is handed back. A
   * rejection (or `ok: false`) means the arena could not be reclaimed.
   */
  release: (reason: 'residency') => Promise<ReleaseOutcome | void>;
  /** True while a session (not just a worker) is alive. */
  holds: () => boolean;
}

export interface ClaimResult {
  /** Owners whose sessions were released successfully, in release order. */
  released: ModelOwner[];
  /** Owners whose release failed; their memory may still be resident. */
  failed: ModelOwner[];
  /** Wall time spent releasing (ms). */
  releasedMs: number;
  /** True only when the claimant may build a session now. */
  ok: boolean;
}

export class ModelResidency {
  private readonly participants = new Map<ModelOwner, ResidencyParticipant>();
  private readonly order: ModelOwner[] = [];
  /** Claims run one at a time: two features cannot tear each other's session down. */
  private claimQueue: Promise<unknown> = Promise.resolve();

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
   * A failing release is collected in `failed` and the claim is refused
   * (`ok: false`) — the caller must surface the error instead of loading.
   */
  claim(owner: ModelOwner): Promise<ClaimResult> {
    const run = this.claimQueue.then(
      () => this.claimNow(owner),
      () => this.claimNow(owner),
    );
    this.claimQueue = run.catch(() => undefined);
    return run;
  }

  private async claimNow(owner: ModelOwner): Promise<ClaimResult> {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const released: ModelOwner[] = [];
    const failed: ModelOwner[] = [];
    for (const candidate of this.order) {
      if (candidate === owner) continue;
      const participant = this.participants.get(candidate);
      if (!participant || !participant.holds()) continue;
      try {
        const outcome = await participant.release('residency');
        if (outcome && outcome.ok === false) {
          failed.push(candidate);
          console.warn(
            `[Model residency] releasing ${candidate} failed:`,
            outcome.message ?? 'the session did not report a release',
          );
        } else {
          released.push(candidate);
        }
      } catch (error) {
        failed.push(candidate);
        console.warn(`[Model residency] releasing ${candidate} failed:`, (error as Error)?.message ?? error);
      }
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return { released, failed, releasedMs: now - started, ok: failed.length === 0 };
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

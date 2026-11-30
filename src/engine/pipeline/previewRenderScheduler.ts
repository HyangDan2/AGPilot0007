/**
 * P0 HOTFIX — iOS crash: one coalesced, latest-wins preview render queue.
 *
 * A lens-blur slider drag fires a store change per pointer event (`Blur amount`,
 * `Aperture`), and each change used to ask the viewport for a frame. The frame is
 * expensive (graded pass + background plate passes + up-to-64-tap PSF gather),
 * so a drag on a phone produced a queue of stale intermediate frames that kept
 * the GPU busy long after the finger stopped — and every queued frame re-planned
 * the depth field and re-uploaded textures.
 *
 * This scheduler guarantees:
 *  - at most one frame is scheduled at a time (extra requests during the wait
 *    collapse into it, so the frame always renders the *latest* state);
 *  - a request that arrives while `run()` is executing schedules exactly one
 *    follow-up frame instead of stacking a queue;
 *  - `cancel()` drops the pending frame (unmount, context loss).
 *
 * The frame source is injectable so the behaviour is unit-testable without rAF.
 */

export interface PreviewRenderScheduler {
  /** Asks for a frame; collapses into the pending one when already scheduled. */
  request: () => void;
  /** Drops a scheduled frame (never interrupts a running one). */
  cancel: () => void;
  /** True while a frame is scheduled or executing. */
  readonly busy: boolean;
  /** Frames actually executed (diagnostics/tests). */
  readonly runs: number;
  /** Requests collapsed into a pending frame (diagnostics/tests). */
  readonly coalesced: number;
}

export interface SchedulerFrameSource {
  request: (callback: () => void) => number;
  cancel: (handle: number) => void;
}

function defaultFrameSource(): SchedulerFrameSource {
  if (typeof requestAnimationFrame === 'function') {
    return {
      request: (callback) => requestAnimationFrame(callback),
      cancel: (handle) => cancelAnimationFrame(handle),
    };
  }
  // Non-visual environments (tests, workers) still get one frame per macrotask.
  return {
    request: (callback) => setTimeout(callback, 0) as unknown as number,
    cancel: (handle) => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
  };
}

export function createPreviewRenderScheduler(
  run: () => void,
  frameSource: SchedulerFrameSource = defaultFrameSource(),
): PreviewRenderScheduler {
  let handle: number | null = null;
  let executing = false;
  let runs = 0;
  let coalesced = 0;

  const flush = () => {
    handle = null;
    executing = true;
    runs += 1;
    try {
      run();
    } finally {
      executing = false;
    }
  };

  return {
    request() {
      if (handle !== null || executing) {
        // A frame is already queued (or drawing): the next frame will read the
        // newest state anyway, so dropping this request loses nothing.
        if (handle !== null) coalesced += 1;
        else handle = frameSource.request(flush);
        return;
      }
      handle = frameSource.request(flush);
    },
    cancel() {
      if (handle === null) return;
      frameSource.cancel(handle);
      handle = null;
    },
    get busy() {
      return handle !== null || executing;
    },
    get runs() {
      return runs;
    },
    get coalesced() {
      return coalesced;
    },
  };
}

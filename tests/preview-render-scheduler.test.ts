import { describe, expect, it } from 'vitest';
import {
  createPreviewRenderScheduler,
  type SchedulerFrameSource,
} from '../src/engine/pipeline/previewRenderScheduler';

/** Manual frame clock: `tick()` runs the frame that is currently scheduled. */
function manualFrames() {
  let nextHandle = 1;
  const queued = new Map<number, () => void>();
  const source: SchedulerFrameSource = {
    request(callback) {
      const handle = nextHandle++;
      queued.set(handle, callback);
      return handle;
    },
    cancel(handle) {
      queued.delete(handle);
    },
  };
  return {
    source,
    get pending() {
      return queued.size;
    },
    tick() {
      const [handle, callback] = [...queued.entries()][0] ?? [];
      if (handle === undefined || !callback) return false;
      queued.delete(handle);
      callback();
      return true;
    },
  };
}

describe('preview render scheduler (P0 slider coalescing)', () => {
  it('collapses a burst of slider events into one frame', () => {
    const frames = manualFrames();
    let renders = 0;
    const scheduler = createPreviewRenderScheduler(() => {
      renders += 1;
    }, frames.source);

    for (let i = 0; i < 25; i++) scheduler.request();
    expect(frames.pending).toBe(1);
    expect(scheduler.coalesced).toBe(24);

    frames.tick();
    expect(renders).toBe(1);
    expect(scheduler.busy).toBe(false);
  });

  it('renders one follow-up frame for a request that arrives mid-render', () => {
    const frames = manualFrames();
    let renders = 0;
    const scheduler = createPreviewRenderScheduler(() => {
      renders += 1;
      // State changed while the frame was executing (a slider still moving).
      if (renders === 1) scheduler.request();
    }, frames.source);

    scheduler.request();
    frames.tick();
    expect(renders).toBe(1);
    expect(frames.pending).toBe(1);

    frames.tick();
    expect(renders).toBe(2);
    expect(frames.pending).toBe(0);
  });

  it('never queues more than one frame however long the burst is', () => {
    const frames = manualFrames();
    let renders = 0;
    const scheduler = createPreviewRenderScheduler(() => {
      renders += 1;
      for (let i = 0; i < 10; i++) scheduler.request();
    }, frames.source);

    scheduler.request();
    for (let frame = 0; frame < 5; frame++) {
      frames.tick();
      expect(frames.pending).toBeLessThanOrEqual(1);
    }
    expect(renders).toBe(5);
  });

  it('drops a pending frame on cancel', () => {
    const frames = manualFrames();
    let renders = 0;
    const scheduler = createPreviewRenderScheduler(() => {
      renders += 1;
    }, frames.source);

    scheduler.request();
    scheduler.cancel();
    expect(frames.pending).toBe(0);
    expect(frames.tick()).toBe(false);
    expect(renders).toBe(0);
    expect(scheduler.busy).toBe(false);
    expect(scheduler.runs).toBe(0);
  });

  it('a throwing frame does not wedge the queue', () => {
    const frames = manualFrames();
    let renders = 0;
    const scheduler = createPreviewRenderScheduler(() => {
      renders += 1;
      if (renders === 1) throw new Error('WebGL render error');
    }, frames.source);

    scheduler.request();
    expect(() => frames.tick()).toThrow('WebGL render error');
    expect(scheduler.busy).toBe(false);
    scheduler.request();
    frames.tick();
    expect(renders).toBe(2);
  });
});

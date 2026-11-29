import type { VideoPreviewSession, VideoTrim } from '../contracts/video';
import { describeMediaError, describeVideoFailure, type VideoFailureDetail } from './errors';
import {
  VIDEO_PREVIEW_LADDER,
  previewSizeFor,
  type VideoPreviewProfile,
  type VideoPreviewScheduler,
  type VideoPreviewSize,
  type VideoPreviewStats,
  type VideoPreviewStatus,
} from './preview';

/**
 * Playback driver for the contract's pull session (WO-P1-CORRECTIVE). Each
 * presented frame (`requestVideoFrameCallback`) asks the session for the graded
 * frame at the current playhead. One render is in flight at a time: presented
 * frames that arrive meanwhile are dropped, never queued, so audio/video
 * playback never lags behind the grade. When the sustained per-frame cost
 * exceeds the budget the player steps one rung down the documented ladder.
 */

const ROLLING_WINDOW = 12;
const DROP_NOTICE_MS = 1000;

export interface VideoPreviewFrameEvent {
  frames: number;
  dropped: number;
  lastMs: number;
  resolution: VideoPreviewSize;
  timeSec: number;
}

export interface LivePreviewPlayerOptions {
  video: HTMLVideoElement;
  /** Visible canvas the graded frame is copied into. */
  canvas: HTMLCanvasElement;
  /** Opens a session capped at `maxDimension`; called again on ladder steps. */
  createSession: (maxDimension: number) => Promise<VideoPreviewSession>;
  profile?: VideoPreviewProfile;
  /** Further cap the ladder start (tests / tiny screens). */
  maxLongSide?: number;
  /** Sustained average above this per-frame cost steps the ladder down. */
  frameBudgetMs?: number;
  /** Optional trim window; playback loops to start when the playhead reaches end. */
  getTrim?: () => VideoTrim | null;
  codec?: string | null;
  scheduler?: VideoPreviewScheduler;
  onStatus?: (status: VideoPreviewStatus) => void;
  onFrame?: (event: VideoPreviewFrameEvent) => void;
  now?: () => number;
}

export interface VideoPreviewPlayer {
  start(): void;
  stop(): void;
  dispose(): void;
  readonly active: boolean;
  readonly resolution: VideoPreviewSize;
  stats(): VideoPreviewStats;
}

function defaultScheduler(video: HTMLVideoElement): VideoPreviewScheduler {
  if (typeof video.requestVideoFrameCallback === 'function' && typeof video.cancelVideoFrameCallback === 'function') {
    return {
      request: (callback) => video.requestVideoFrameCallback(() => callback()),
      cancel: (handle) => video.cancelVideoFrameCallback(handle as number),
    };
  }
  return {
    request: (callback) => requestAnimationFrame(callback),
    cancel: (handle) => cancelAnimationFrame(handle as number),
  };
}

export function createLivePreviewPlayer(options: LivePreviewPlayerOptions): VideoPreviewPlayer {
  const { video, canvas } = options;
  const profile = options.profile ?? 'desktop';
  const ladder = VIDEO_PREVIEW_LADDER[profile];
  const budgetMs = options.frameBudgetMs ?? 33.4;
  const now = options.now ?? (() => performance.now());
  const scheduler = options.scheduler ?? defaultScheduler(video);

  let ladderIndex = ladder.findIndex((value) => value <= (options.maxLongSide ?? ladder[0]));
  if (ladderIndex < 0) ladderIndex = ladder.length - 1;
  let session: VideoPreviewSession | null = null;
  let opening: Promise<void> | null = null;
  let size: VideoPreviewSize = { width: 0, height: 0 };
  let handle: unknown = null;
  let active = false;
  let disposed = false;
  let failed = false;
  let pending = false;
  let lastDropNotice = 0;
  const durations: number[] = [];
  const stats: VideoPreviewStats = { frames: 0, dropped: 0, loops: 0, stepsDown: 0, lastMs: 0, averageMs: 0, resolution: { width: 0, height: 0 } };

  const emit = (status: VideoPreviewStatus) => {
    try {
      options.onStatus?.(status);
    } catch {
      // a throwing status listener must not break playback
    }
  };

  const stopWith = (failure: VideoFailureDetail) => {
    failed = true;
    active = false;
    if (handle !== null) {
      scheduler.cancel(handle);
      handle = null;
    }
    emit({ kind: failure.kind === 'decode' ? 'decode-error' : 'renderer-error', resolution: size, failure, detail: failure.message });
  };

  const schedule = () => {
    handle = scheduler.request(tick);
  };

  const openSession = (index: number, detail?: string): Promise<void> => {
    const maxDimension = ladder[index];
    // Detach the old session while the replacement opens so no render can be
    // in flight on it when it is disposed.
    const previous = session;
    session = null;
    const next = options.createSession(maxDimension).then(
      (created) => {
        previous?.dispose();
        if (disposed || !active) {
          created.dispose();
          return;
        }
        session = created;
        size = previewSizeFor(video.videoWidth || 2, video.videoHeight || 2, maxDimension);
        stats.resolution = size;
        canvas.width = size.width;
        canvas.height = size.height;
        const started = stats.frames === 0 && stats.stepsDown === 0;
        emit({ kind: started ? 'started' : 'resolution', resolution: size, stepsDown: stats.stepsDown, ...(detail ? { detail } : {}) });
      },
      (error: unknown) => {
        previous?.dispose();
        if (!disposed) stopWith(describeVideoFailure(error, { codec: options.codec }));
      },
    );
    opening = next.finally(() => {
      opening = null;
    });
    return opening;
  };

  const stepDown = (averageMs: number) => {
    if (ladderIndex >= ladder.length - 1) return;
    ladderIndex += 1;
    durations.length = 0;
    stats.stepsDown += 1;
    void openSession(
      ladderIndex,
      `Preview stepped down to ${ladder[ladderIndex]} px long side after ${averageMs.toFixed(1)} ms/frame sustained`,
    );
  };

  function tick(): void {
    handle = null;
    if (!active || disposed) return;
    schedule();
    if (pending) {
      stats.dropped += 1;
      const stamp = now();
      if (stamp - lastDropNotice > DROP_NOTICE_MS) {
        lastDropNotice = stamp;
        emit({ kind: 'dropped', resolution: size, detail: 'Dropping preview frames to keep the playhead real-time' });
      }
      return;
    }
    if (video.error) {
      const failure = describeMediaError(video.error, options.codec);
      if (failure) stopWith(failure);
      return;
    }
    const trim = options.getTrim?.() ?? null;
    if (trim && trim.endSec > trim.startSec && video.currentTime >= trim.endSec - 1e-3) {
      video.currentTime = trim.startSec;
      stats.loops += 1;
      return;
    }
    if (!session) return;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      stopWith({
        kind: 'renderer',
        code: 'display-context',
        message: '2D display context unavailable',
        guidance: 'Restart the workspace; the browser refused a 2D canvas.',
      });
      return;
    }
    const timeSec = video.currentTime;
    const startedAt = now();
    pending = true;
    session.renderFrameAt(timeSec).then(
      (frame) => {
        pending = false;
        if (disposed || !active) return;
        if (frame) {
          const width = 'width' in frame ? Number(frame.width) : size.width;
          const height = 'height' in frame ? Number(frame.height) : size.height;
          if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
            canvas.width = width;
            canvas.height = height;
            size = { width, height };
            stats.resolution = size;
          }
          context.drawImage(frame, 0, 0, canvas.width, canvas.height);
          stats.frames += 1;
        }
        const elapsed = now() - startedAt;
        stats.lastMs = elapsed;
        durations.push(elapsed);
        if (durations.length > ROLLING_WINDOW) durations.shift();
        if (durations.length >= ROLLING_WINDOW) {
          const average = durations.reduce((sum, value) => sum + value, 0) / durations.length;
          stats.averageMs = average;
          if (average > budgetMs) stepDown(average);
        }
        try {
          options.onFrame?.({ frames: stats.frames, dropped: stats.dropped, lastMs: elapsed, resolution: { ...size }, timeSec });
        } catch {
          // a throwing frame listener must not break playback
        }
      },
      (error: unknown) => {
        pending = false;
        if (!disposed && active) stopWith(describeVideoFailure(error, { codec: options.codec }));
      },
    );
  }

  return {
    start() {
      if (disposed || active || failed) return;
      active = true;
      if (!session && !opening) void openSession(ladderIndex);
      schedule();
    },
    stop() {
      if (!active) return;
      active = false;
      if (handle !== null) {
        scheduler.cancel(handle);
        handle = null;
      }
      emit({ kind: 'stopped', resolution: size });
    },
    dispose() {
      if (disposed) return;
      this.stop();
      disposed = true;
      session?.dispose();
      session = null;
      canvas.width = 0;
      canvas.height = 0;
    },
    get active() {
      return active;
    },
    get resolution() {
      return { ...size };
    },
    stats() {
      return { ...stats, resolution: { ...stats.resolution } };
    },
  };
}
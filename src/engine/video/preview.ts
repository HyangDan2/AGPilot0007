import type { RenderSettings } from '../pipeline/renderSettings';
import { describeMediaError, describeVideoFailure, type VideoFailureDetail } from './errors';
import type { VideoTrim } from './types';

/**
 * Live video grading (WO-P1-CORRECTIVE): renders every presented video frame
 * through the same graded pipeline the export uses, at a capped resolution.
 *
 * The session owns the loop discipline: `requestVideoFrameCallback` schedules
 * work only after a frame was presented, one render is in flight at a time
 * (newer frames are dropped, never queued), and sustained per-frame cost steps
 * the documented resolution ladder down once. Grade settings are pulled every
 * frame from the caller, so slider edits appear on the next presented frame
 * without recreating the renderer (only a film/LUT change recreates it).
 * GL commands stay on the main thread — the existing renderer has no
 * OffscreenCanvas path — but they run off the input/rAF critical path.
 */

export type VideoPreviewProfile = 'desktop' | 'mobile';

/** Documented preview ladder (long side, px). The session never goes above index 0. */
export const VIDEO_PREVIEW_LADDER: Readonly<Record<VideoPreviewProfile, readonly number[]>> = Object.freeze({
  desktop: Object.freeze([1280, 960, 720, 540]),
  mobile: Object.freeze([960, 720, 540]),
});

export interface VideoPreviewSize {
  width: number;
  height: number;
}

/** Long-side cap with aspect preserved, rounded to even pixels. */
export function previewSizeFor(sourceWidth: number, sourceHeight: number, longSide: number): VideoPreviewSize {
  const width = Math.max(1, Math.round(sourceWidth) || 1);
  const height = Math.max(1, Math.round(sourceHeight) || 1);
  const scale = Math.min(1, longSide / Math.max(width, height));
  const even = (value: number) => Math.max(2, 2 * Math.round(value / 2));
  return { width: even(width * scale), height: even(height * scale) };
}

/** The subset of the graded renderer the session drives. */
export interface VideoPreviewFrameRenderer {
  renderFrame(frame: CanvasImageSource): Promise<void> | void;
  resize(width: number, height: number): void;
  dispose(): void;
}

export type VideoPreviewStatusKind =
  | 'started'
  | 'resolution'
  | 'dropped'
  | 'decode-error'
  | 'renderer-error'
  | 'stopped';

export interface VideoPreviewStatus {
  kind: VideoPreviewStatusKind;
  resolution: VideoPreviewSize;
  detail?: string;
  stepsDown?: number;
  /** Present on decode-error / renderer-error. */
  failure?: VideoFailureDetail;
}

export interface VideoPreviewStats {
  frames: number;
  dropped: number;
  loops: number;
  stepsDown: number;
  lastMs: number;
  averageMs: number;
  resolution: VideoPreviewSize;
}

export interface VideoPreviewScheduler {
  request(callback: () => void): unknown;
  cancel(handle: unknown): void;
}

export interface VideoPreviewOptions {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  /** Read every presented frame; a new object per call is fine (copied into a stable one). */
  getSettings: () => RenderSettings;
  /** Optional trim window; playback loops to start when the playhead reaches end. */
  getTrim?: () => VideoTrim | null;
  profile?: VideoPreviewProfile;
  /** Further cap the ladder (tests / tiny screens). */
  maxLongSide?: number;
  /** Sustained average above this per-frame cost steps the ladder down. */
  frameBudgetMs?: number;
  /** Codec label for decode guidance. */
  codec?: string | null;
  createRenderer: (canvas: HTMLCanvasElement, settings: RenderSettings) => VideoPreviewFrameRenderer;
  createStagingCanvas?: () => HTMLCanvasElement;
  scheduler?: VideoPreviewScheduler;
  onStatus?: (status: VideoPreviewStatus) => void;
  now?: () => number;
}

export interface VideoPreviewSession {
  start(): void;
  stop(): void;
  dispose(): void;
  readonly active: boolean;
  readonly resolution: VideoPreviewSize;
  stats(): VideoPreviewStats;
}

const ROLLING_WINDOW = 12;
const DROP_NOTICE_MS = 1000;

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

export function createVideoPreviewSession(options: VideoPreviewOptions): VideoPreviewSession {
  const { video, canvas } = options;
  const profile = options.profile ?? 'desktop';
  const ladder = VIDEO_PREVIEW_LADDER[profile];
  const cap = Math.max(2, Math.min(options.maxLongSide ?? ladder[0], ladder[0]));
  const budgetMs = options.frameBudgetMs ?? 33.4;
  const now = options.now ?? (() => performance.now());
  const scheduler = options.scheduler ?? defaultScheduler(video);
  const createStaging = options.createStagingCanvas ?? (() => document.createElement('canvas'));

  // Stable identity: the renderer holds this object and the pipeline reads it
  // per frame, so grade edits land without a recreate (a new object would not).
  const settings: RenderSettings = { ...options.getSettings() };
  let appliedFilm = settings.filmId ?? null;

  let ladderIndex = ladder.findIndex((value) => value <= cap);
  if (ladderIndex < 0) ladderIndex = ladder.length - 1;
  let size: VideoPreviewSize = { width: 0, height: 0 };
  let renderer: VideoPreviewFrameRenderer | null = null;
  let staging: HTMLCanvasElement | null = null;
  let handle: unknown = null;
  let active = false;
  let rendering = false;
  let disposed = false;
  let failed = false;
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

  const targetSize = (): VideoPreviewSize | null => {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return null;
    return previewSizeFor(width, height, ladder[Math.min(ladderIndex, ladder.length - 1)]);
  };

  const resizeTo = (next: VideoPreviewSize) => {
    size = next;
    stats.resolution = next;
    canvas.width = next.width;
    canvas.height = next.height;
    if (staging) {
      staging.width = next.width;
      staging.height = next.height;
    }
    renderer?.resize(next.width, next.height);
  };

  const ensureRenderer = (): boolean => {
    if (renderer) return true;
    const next = targetSize();
    if (!next) return false;
    resizeTo(next);
    staging = createStaging();
    staging.width = next.width;
    staging.height = next.height;
    renderer = options.createRenderer(canvas, settings);
    emit({ kind: 'started', resolution: next });
    return true;
  };

  const recreateRenderer = () => {
    renderer?.dispose();
    renderer = null;
    appliedFilm = settings.filmId ?? null;
    ensureRenderer();
  };

  const schedule = () => {
    handle = scheduler.request(tick);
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

  const stepDown = (averageMs: number) => {
    if (ladderIndex >= ladder.length - 1) return;
    ladderIndex += 1;
    const next = targetSize();
    if (!next) return;
    resizeTo(next);
    durations.length = 0;
    stats.stepsDown += 1;
    emit({
      kind: 'resolution',
      resolution: next,
      stepsDown: stats.stepsDown,
      detail: `Preview stepped down to ${next.width}×${next.height} after ${averageMs.toFixed(1)} ms/frame sustained`,
    });
  };

  const finish = (startedAt: number, error?: unknown) => {
    rendering = false;
    if (error !== undefined) {
      stopWith(describeVideoFailure(error, { codec: options.codec }));
      return;
    }
    const elapsed = now() - startedAt;
    stats.frames += 1;
    stats.lastMs = elapsed;
    durations.push(elapsed);
    if (durations.length > ROLLING_WINDOW) durations.shift();
    if (durations.length >= ROLLING_WINDOW) {
      const average = durations.reduce((sum, value) => sum + value, 0) / durations.length;
      stats.averageMs = average;
      if (average > budgetMs) stepDown(average);
    }
  };

  function tick(): void {
    handle = null;
    if (!active || disposed) return;
    schedule();
    if (rendering) {
      stats.dropped += 1;
      const stamp = now();
      if (stamp - lastDropNotice > DROP_NOTICE_MS) {
        lastDropNotice = stamp;
        emit({ kind: 'dropped', resolution: size, detail: 'Dropping preview frames to keep the playhead real-time' });
      }
      return;
    }
    const mediaError = video.error;
    if (mediaError) {
      const failure = describeMediaError(mediaError, options.codec);
      if (failure) stopWith(failure);
      return;
    }
    if (!ensureRenderer() || !renderer || !staging) return;
    const trim = options.getTrim?.() ?? null;
    if (trim && trim.endSec > trim.startSec && video.currentTime >= trim.endSec - 1e-3) {
      video.currentTime = trim.startSec;
      stats.loops += 1;
      return;
    }
    const nextSettings = options.getSettings();
    const nextFilm = nextSettings.filmId ?? null;
    if (nextFilm !== appliedFilm) recreateRenderer();
    Object.assign(settings, nextSettings);
    const context = staging.getContext('2d');
    if (!context) {
      stopWith({ kind: 'renderer', code: 'staging-context', message: '2D staging context unavailable', guidance: 'Restart the workspace; the browser refused a 2D canvas.' });
      return;
    }
    context.drawImage(video, 0, 0, size.width, size.height);
    rendering = true;
    const startedAt = now();
    Promise.resolve(renderer.renderFrame(staging)).then(
      () => finish(startedAt),
      (error: unknown) => finish(startedAt, error),
    );
  }

  return {
    start() {
      if (disposed || active || failed) return;
      active = true;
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
      renderer?.dispose();
      renderer = null;
      if (staging) {
        staging.width = 0;
        staging.height = 0;
        staging = null;
      }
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
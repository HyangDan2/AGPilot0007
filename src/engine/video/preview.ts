import { VideoSampleSink, type VideoSample } from 'mediabunny';
import type { VideoGradeSettings, VideoPreviewSession } from '../contracts/video';
import type { RenderSettings } from '../pipeline/renderSettings';
import { openVideo } from './asset';
import { VideoCapabilityError } from './errors';

/**
 * Live video grading (WO-P1-CORRECTIVE): every preview frame runs through the
 * same graded renderer the export uses, at a capped preview resolution.
 *
 * Q01's contract is pull-based (`renderFrameAt(timeSec)`); the playback loop
 * that drives it from `requestVideoFrameCallback` lives in `playback.ts`. This
 * module owns decoding and grading only. Grade settings are re-read on every
 * frame, so slider edits land on the next presented frame without recreating
 * the renderer (only a film/LUT change recreates it).
 */

export type VideoPreviewProfile = 'desktop' | 'mobile';

/** Documented preview ladder (long side, px). The player never goes above index 0. */
export const VIDEO_PREVIEW_LADDER: Readonly<Record<VideoPreviewProfile, readonly number[]>> = Object.freeze({
  desktop: Object.freeze([1280, 960, 720, 540]),
  mobile: Object.freeze([960, 720, 540]),
});

export interface VideoPreviewSize {
  width: number;
  height: number;
}

/** Long-side cap with aspect preserved, rounded to even pixels. Never upscales. */
export function previewSizeFor(sourceWidth: number, sourceHeight: number, longSide: number): VideoPreviewSize {
  const width = Math.max(1, Math.round(sourceWidth) || 1);
  const height = Math.max(1, Math.round(sourceHeight) || 1);
  const scale = Math.min(1, longSide / Math.max(width, height));
  const even = (value: number) => Math.max(2, 2 * Math.round(value / 2));
  return { width: even(width * scale), height: even(height * scale) };
}

/** The subset of the graded renderer the session drives (Q03 preview contract). */
export interface VideoPreviewFrameRenderer {
  renderFrame(frame: CanvasImageSource): Promise<void> | void;
  resize(width: number, height: number): void;
  dispose(): void;
}

/** One decoded frame; `draw` applies rotation/flip and scales into the target rect. */
export interface PreviewSourceSample {
  draw(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number): void;
  close(): void;
}

/** Decode seam: the default opener uses mediabunny; tests inject fakes. */
export interface PreviewSource {
  readonly width: number;
  readonly height: number;
  readonly codec: string;
  readonly canDecode: boolean;
  sampleAt(timeSec: number): Promise<PreviewSourceSample | null>;
  close(): void;
}

export type PreviewSourceOpener = (file: Blob) => Promise<PreviewSource>;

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
  failure?: import('./errors').VideoFailureDetail;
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

export interface GradedPreviewSessionOptions {
  file: Blob;
  /** Read once per rendered frame so grade edits apply without a new session. */
  grade: () => VideoGradeSettings;
  /** Long-edge cap for the render raster; fixed for the session's lifetime. */
  maxDimension: number;
  createRenderer: (canvas: HTMLCanvasElement, settings: RenderSettings) => VideoPreviewFrameRenderer;
  createCanvas?: () => HTMLCanvasElement;
  openSource?: PreviewSourceOpener;
}

/**
 * Sequential decode for playback: `getSample` re-seeks per call, while the
 * `samples()` iterator pre-decodes ahead and yields every frame once. The
 * session advances it for monotonic playheads, closes skipped frames, and
 * restarts slightly before the playhead on a seek.
 */
const SEEK_EPSILON = 0.02;
const SEEK_BACKOFF = 0.25;

async function openMediabunnySource(file: Blob): Promise<PreviewSource> {
  const opened = await openVideo(file);
  const sink = new VideoSampleSink(opened.videoTrack);
  let iterator: AsyncGenerator<VideoSample> | null = null;
  let lookahead: VideoSample | null = null;
  let lastTime = -Infinity;
  let closed = false;

  const reset = async (startAt: number) => {
    lookahead?.close();
    lookahead = null;
    const previous = iterator;
    iterator = null;
    if (previous) {
      try {
        await previous.return(undefined);
      } catch {
        // a failed seek closes the previous decoder; nothing to salvage
      }
    }
    iterator = sink.samples(Math.max(0, startAt));
  };

  return {
    width: opened.meta.width,
    height: opened.meta.height,
    codec: opened.meta.videoCodec,
    canDecode: opened.meta.canDecode,
    async sampleAt(timeSec) {
      const time = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0);
      if (!iterator || time < lastTime - SEEK_EPSILON) await reset(Math.max(0, time - SEEK_BACKOFF));
      lastTime = time;
      let covering: VideoSample | null = null;
      while (iterator) {
        if (!lookahead) {
          const next = await iterator.next();
          if (next.done) {
            iterator = null;
            break;
          }
          lookahead = next.value;
        }
        if (lookahead.timestamp > time + 1e-6) break;
        covering?.close();
        covering = lookahead;
        lookahead = null;
      }
      if (!covering) return null;
      const sample = covering;
      return {
        draw: (context, x, y, width, height) => sample.draw(context, x, y, width, height),
        close: () => sample.close(),
      };
    },
    close() {
      if (closed) return;
      closed = true;
      lookahead?.close();
      lookahead = null;
      void iterator?.return(undefined).catch(() => undefined);
      iterator = null;
      opened.input.dispose();
    },
  };
}

/**
 * Builds the contract session for one clip. Decoding a frame is the only work
 * per call; callers serialize calls (the playback player keeps one in flight).
 * `renderFrameAt` resolves the graded canvas, or `null` when no frame exists at
 * that position (e.g. a seek past the last sample).
 */
export async function createGradedPreviewSession(options: GradedPreviewSessionOptions): Promise<VideoPreviewSession> {
  const openSource = options.openSource ?? openMediabunnySource;
  const createCanvas = options.createCanvas ?? (() => document.createElement('canvas'));
  const source = await openSource(options.file);
  if (!source.canDecode) {
    source.close();
    throw new VideoCapabilityError('decode-unavailable', `This browser cannot decode ${source.codec}`);
  }

  const size = previewSizeFor(source.width, source.height, options.maxDimension);
  const staging = createCanvas();
  staging.width = size.width;
  staging.height = size.height;
  const context = staging.getContext('2d', { alpha: false });
  if (!context) {
    source.close();
    throw new Error('2D staging context unavailable for the video preview');
  }

  // Stable identity: the renderer keeps this object and the pipeline reads it
  // per frame, so Object.assign on grade edits lands without a recreate.
  const settings: RenderSettings = { ...options.grade() };
  let appliedFilm = settings.filmId ?? null;
  let target = createCanvas();
  target.width = size.width;
  target.height = size.height;
  let renderer = options.createRenderer(target, settings);
  renderer.resize(size.width, size.height);
  let disposed = false;
  let chain: Promise<unknown> = Promise.resolve();

  const applyGrade = () => {
    const next = options.grade();
    const nextFilm = next.filmId ?? null;
    if (nextFilm !== appliedFilm) {
      // The LUT is uploaded once per renderer, so a film change needs a fresh
      // renderer; a canvas cannot hand out a second WebGL2 context.
      renderer.dispose();
      target = createCanvas();
      target.width = size.width;
      target.height = size.height;
      appliedFilm = nextFilm;
      Object.assign(settings, next);
      renderer = options.createRenderer(target, settings);
      renderer.resize(size.width, size.height);
      return;
    }
    Object.assign(settings, next);
  };

  return {
    renderFrameAt(timeSec: number): Promise<CanvasImageSource | null> {
      const run = chain.then(async () => {
        if (disposed) return null;
        const sample = await source.sampleAt(timeSec);
        if (!sample) return null;
        try {
          if (disposed) return null;
          applyGrade();
          sample.draw(context, 0, 0, size.width, size.height);
          await renderer.renderFrame(staging);
          return target;
        } finally {
          sample.close();
        }
      });
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      source.close();
      renderer.dispose();
      staging.width = 0;
      staging.height = 0;
      target.width = 0;
      target.height = 0;
    },
  };
}
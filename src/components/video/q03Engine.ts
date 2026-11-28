import { getVideoEngine, registerVideoEngine, type VideoEngine, type VideoGradeSettings } from './engine';
import type { VideoContainer } from './engine';
import { isMobileProfile } from './capabilities';
import { useEditorStore } from '../../stores/editorStore';
import type { VideoPreviewRequest, VideoPreviewSession, VideoTrim } from '../../engine/contracts/video';
import type { VideoPreviewProfile, VideoPreviewStatus } from '../../engine/video/preview';
import type { VideoPreviewFrameEvent, VideoPreviewPlayer } from '../../engine/video/playback';
import type { RenderSettings } from '../../engine/pipeline/renderSettings';
import type { VideoFrameRenderer } from '../../engine/renderer/frameRenderer';

type EngineVideoModule = typeof import('../../engine/video');
type FrameRendererModule = typeof import('../../engine/renderer/frameRenderer');

let engineVideo: Promise<EngineVideoModule> | null = null;
let frameRenderer: Promise<FrameRendererModule> | null = null;

/**
 * The shell (App → Workspace) must not pull mediabunny into the eager chunk, so
 * engine/video is only referenced through this dynamic import. Probe and export
 * are already async paths; the first open pays a one-time chunk load.
 */
function loadEngineVideo(): Promise<EngineVideoModule> {
  engineVideo ??= import('../../engine/video');
  return engineVideo;
}

/** The graded renderer rides the same lazy boundary (WebGL pipeline, no shell cost). */
function loadFrameRenderer(): Promise<FrameRendererModule> {
  frameRenderer ??= import('../../engine/renderer/frameRenderer');
  return frameRenderer;
}

/** Same suffix as the photo exporter so a video keeps the Film Studio naming. */
export function videoExportFilename(name: string, container: VideoContainer): string {
  const base = name.replace(/\.[^.]+$/, '') || 'video';
  return `${base}_HD2Lab_FilmStudio.${container}`;
}

/** The CURRENT store grade, read per presented frame so slider edits land immediately. */
function currentVideoGrade(): VideoGradeSettings {
  const editor = useEditorStore.getState();
  return {
    filmId: editor.activeFilmId,
    adjustments: editor.adjustments,
    curves: editor.curves,
    camera: editor.camera,
    colorMixer: editor.colorMixer,
    sharpening: editor.sharpening,
    geometry: editor.geometry,
    optical: editor.optical ?? undefined,
    localAdjustments: editor.localAdjustments,
  };
}

/** Q01's graded renderer types frames as VideoFrame | ImageBitmap; the session feeds a 2D canvas. */
function toPreviewRenderer(renderer: VideoFrameRenderer) {
  return {
    renderFrame: (frame: CanvasImageSource) => renderer.renderFrame(frame as ImageBitmap),
    resize: (width: number, height: number) => renderer.resize(width, height),
    dispose: () => renderer.dispose(),
  };
}

/** Contract session: decode + grade one frame on demand at `maxDimension`. */
async function createContractPreview(request: VideoPreviewRequest): Promise<VideoPreviewSession> {
  const [engine, { createVideoFrameRenderer }] = await Promise.all([loadEngineVideo(), loadFrameRenderer()]);
  return engine.createGradedPreviewSession({
    file: request.file,
    grade: request.grade,
    maxDimension: request.maxDimension,
    createRenderer: (canvas, settings: RenderSettings) => toPreviewRenderer(createVideoFrameRenderer(canvas, settings)),
  });
}

export interface Q03LivePreviewRequest {
  file: File;
  video: HTMLVideoElement;
  /** Visible canvas that receives the graded playback frames. */
  canvas: HTMLCanvasElement;
  /** Trim window; playback loops to start when the playhead reaches end. */
  getTrim?: () => VideoTrim | null;
  onStatus?: (status: VideoPreviewStatus) => void;
  onFrame?: (event: VideoPreviewFrameEvent) => void;
  profile?: VideoPreviewProfile;
  maxLongSide?: number;
  frameBudgetMs?: number;
  codec?: string | null;
}

/**
 * Integration entry for the video workspace: one player per clip/session,
 * `start()` on play, `stop()` on pause, `dispose()` on close or clip switch.
 * Grades come from the live editor store every frame; the player applies the
 * documented ladder and drop policy on top of the contract session.
 */
export async function startQ03LivePreview(request: Q03LivePreviewRequest): Promise<VideoPreviewPlayer> {
  const { createLivePreviewPlayer } = await loadEngineVideo();
  return createLivePreviewPlayer({
    video: request.video,
    canvas: request.canvas,
    profile: request.profile ?? (isMobileProfile() ? 'mobile' : 'desktop'),
    maxLongSide: request.maxLongSide,
    frameBudgetMs: request.frameBudgetMs,
    codec: request.codec,
    getTrim: request.getTrim,
    onStatus: request.onStatus,
    onFrame: request.onFrame,
    createSession: (maxDimension) => createContractPreview({ file: request.file, grade: currentVideoGrade, maxDimension }),
  });
}

export interface Q03VideoEngine extends VideoEngine {
  /** Single graded frame at the playhead (paused path). */
  renderFrame?(request: { file: File; timeSec: number; grade: VideoGradeSettings }): Promise<HTMLCanvasElement | null>;
  createPreview?(request: VideoPreviewRequest): Promise<VideoPreviewSession>;
}

/**
 * Q03 controller binding: `startVideoExport` already satisfies the contract
 * handle; this adapter lifts the produced blob/filename and injects Q01's
 * per-frame graded renderer so the export matches the photo pipeline.
 */
const q03Engine: Q03VideoEngine = {
  async probe() {
    const engine = await loadEngineVideo();
    return engine.probeVideoCapabilities();
  },
  async renderFrame({ file, timeSec, grade }) {
    const [engine, { createVideoFrameRenderer }] = await Promise.all([loadEngineVideo(), loadFrameRenderer()]);
    return engine.renderVideoFrame(file, timeSec, {
      settings: grade,
      createRenderer: (target, settings) => toPreviewRenderer(createVideoFrameRenderer(target, settings)),
    });
  },
  async createPreview(request) {
    return createContractPreview(request);
  },
  async exportVideo({ file, settings, grade }) {
    const [engine, { createVideoFrameRenderer }] = await Promise.all([loadEngineVideo(), loadFrameRenderer()]);
    const canvas = document.createElement('canvas');
    const renderer = createVideoFrameRenderer(canvas, grade);
    let task;
    try {
      task = engine.startVideoExport(file, { settings, renderer, canvas });
    } catch (error) {
      renderer.dispose();
      throw error;
    }
    return {
      promise: task.promise
        .then((result) => ({ blob: result.blob, filename: videoExportFilename(file.name, settings.container) }))
        .finally(() => renderer.dispose()),
      cancel: task.cancel,
      onProgress: task.onProgress,
    };
  },
};

export function bindQ03VideoEngine(): void {
  if (!getVideoEngine()) registerVideoEngine(q03Engine);
}
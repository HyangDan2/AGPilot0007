import type {
  VideoCapabilities,
  VideoExportProgress,
  VideoExportSettings,
  VideoTrim,
  VideoGradeSettings,
  VideoPreviewRequest,
  VideoPreviewSession,
} from '../../engine/contracts/video';

/**
 * UI-facing video engine surface. Types come from Q01's frozen
 * `engine/contracts/video.ts`; Q03 owns the implementation (`engine/video/**`)
 * and this module only holds the binding so the workspace can be built and
 * tested before that engine lands. Until a binding registers, export stays
 * disabled with an explicit note — there is no local fallback.
 */
export type {
  VideoCapabilities,
  VideoExportProgress,
  VideoExportSettings,
  VideoTrim,
  VideoGradeSettings,
  VideoPreviewRequest,
  VideoPreviewSession,
};
export type VideoContainer = VideoExportSettings['container'];
export type VideoCodec = VideoExportSettings['videoCodec'];
export type VideoAudioMode = VideoExportSettings['audioMode'];
export type VideoResolution = VideoExportSettings['resolution'];

/**
 * The contract handle resolves `void`; the workspace needs the finished file to
 * save it. Q03's binding must resolve the produced blob and filename here.
 */
export interface VideoExportHandle {
  promise: Promise<{ blob: Blob; filename: string }>;
  cancel(): void;
  onProgress(callback: (progress: VideoExportProgress) => void): () => void;
}

export interface VideoEngine {
  probe(): Promise<VideoCapabilities>;
  /** A promise lets a lazily loaded engine start without blocking the shell bundle. */
  exportVideo(request: { file: File; settings: VideoExportSettings; grade: VideoGradeSettings }): VideoExportHandle | Promise<VideoExportHandle>;
  /** Single graded frame at the playhead; kept for compatibility (still photos/thumbnails). */
  renderFrame?(request: { file: File; timeSec: number; grade: VideoGradeSettings }): Promise<ImageBitmap | HTMLCanvasElement | null>;
  /**
   * Live graded playback (WO-P1-CORRECTIVE): the engine re-reads `grade()` per
   * frame and renders at a capped preview resolution. Optional so bindings that
   * only export still satisfy the contract.
   */
  createPreview?(request: VideoPreviewRequest): VideoPreviewSession | Promise<VideoPreviewSession>;
}

let engine: VideoEngine | null = null;

export function registerVideoEngine(next: VideoEngine | null): void {
  engine = next;
}

export function getVideoEngine(): VideoEngine | null {
  return engine;
}

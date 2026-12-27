/**
 * Video editor contracts (CP4). Types only: the engine, decode/encode/mux and
 * controller live under Q03's `src/engine/video/**`; the UI lives under Q04's
 * `src/components/video/**`.
 */
import type { AdjustmentSettings, FilmId } from '../../types/film';
import type { ToneCurves } from '../../types/curves';
import type { ColorMixerSettings } from '../../types/colorMixer';
import type { SharpeningSettings } from '../../types/sharpening';
import type { CameraSettings } from '../../types/camera';
import type { GeometryTransform } from './geometry';
import type { OpticalTransform } from './optical';
import type { LocalAdjustmentState } from './localAdjustments';

export interface VideoAssetMeta {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  rotationDeg: number;
  videoCodec: string;
  audioCodec: string | null;
  canDecode: boolean;
}

export interface VideoTrim {
  startSec: number;
  endSec: number;
}

export interface VideoExportSettings {
  container: 'mp4' | 'webm';
  videoCodec: 'avc' | 'vp9';
  audioMode: 'passthrough' | 'aac' | 'none';
  resolution: 'source' | '1080p' | '720p';
  bitrateMbps: number;
  fps: number;
  trim: VideoTrim;
}

export interface VideoCapabilities {
  canDecode: boolean;
  encoders: { avc: boolean; vp9: boolean };
  containers: { mp4: boolean; webm: boolean };
  audioPassthrough: boolean;
}

export interface VideoExportProgress {
  phase: 'decode' | 'render' | 'encode' | 'mux';
  framesDone: number;
  framesTotal: number;
}

/**
 * Completed video export (seam ruling 2026-11-28, WO §7): the promise must
 * carry the finished file so the UI can save it. Q03's richer task result
 * satisfies this shape structurally; extra fields stay Q03-owned.
 */
export interface VideoExportResult {
  blob: Blob;
  mimeType: string;
  bytes: number;
  width: number;
  height: number;
  durationSec: number;
}

/** Cancel rejects the promise with an `AbortError`, matching exportControl. */
export interface VideoExportHandle {
  promise: Promise<VideoExportResult>;
  cancel(): void;
  onProgress(callback: (progress: VideoExportProgress) => void): () => void;
}

/** Grade payload for frame rendering; mirrors the shared RenderSettings groups. */
export interface VideoGradeSettings {
  filmId: FilmId;
  adjustments: AdjustmentSettings;
  curves: ToneCurves;
  camera: CameraSettings;
  colorMixer: ColorMixerSettings;
  sharpening: SharpeningSettings;
  geometry: GeometryTransform;
  optical?: OpticalTransform;
  localAdjustments: LocalAdjustmentState;
}

/**
 * Live graded playback session (WO-P1-CORRECTIVE). Additive: engines without
 * `createPreview` keep the still-frame `renderFrame?` path.
 */
export interface VideoPreviewRequest {
  file: File;
  /**
   * Read once per rendered frame, not once per session, so grade changes apply
   * during playback without restarting the session.
   */
  grade: () => VideoGradeSettings;
  /**
   * Long-edge cap for the preview raster. Implementations downscale explicitly
   * at session start and never decode or grade full resolution per frame.
   */
  maxDimension: number;
}

export interface VideoPreviewSession {
  /** Graded frame at `timeSec` (seconds), bounded by the request's `maxDimension`. */
  renderFrameAt(timeSec: number): Promise<CanvasImageSource | null>;
  dispose(): void;
}

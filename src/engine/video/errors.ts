export type VideoErrorCode =
  | 'no-video-track'
  | 'decode-unavailable'
  | 'unsupported-container'
  | 'unsupported-codec'
  | 'unsupported-audio';

export class VideoCapabilityError extends Error {
  readonly code: VideoErrorCode;
  constructor(code: VideoErrorCode, message: string) {
    super(message);
    this.name = 'VideoCapabilityError';
    this.code = code;
  }
}

export class MemoryBudgetError extends Error {
  readonly code = 'MemoryBudgetExceeded';
  constructor(message: string, readonly detail: Record<string, number>) {
    super(message);
    this.name = 'MemoryBudgetError';
  }
}

export function abortError(): DOMException {
  return new DOMException('Video export cancelled', 'AbortError');
}

/** Which half of the pipeline failed; decode and encode guidance must not be conflated. */
export type VideoFailureKind = 'decode' | 'encode' | 'renderer' | 'budget' | 'unknown';

export interface VideoFailureDetail {
  kind: VideoFailureKind;
  code: string;
  message: string;
  /** Explicit, actionable guidance for the UI. */
  guidance: string;
}

const DECODE_GUIDANCE =
  'Playback decode failed in this browser. Convert the clip to H.264/AAC (MP4) or VP9/Opus (WebM) and re-import; export settings cannot fix an unplayable source.';
const ENCODE_GUIDANCE =
  'Playback works but this device cannot encode the selected codec at this size. Pick the other container/codec or a lower resolution.';

/** Maps the media element's `MediaError` (the <video> decode path) to explicit guidance. */
export function describeMediaError(error: MediaError | null | undefined, codec?: string | null): VideoFailureDetail | null {
  if (!error) return null;
  const label = codec ? ` (${codec})` : '';
  switch (error.code) {
    case 1:
      return { kind: 'decode', code: 'playback-aborted', message: `Playback was aborted${label}${error.message ? `: ${error.message}` : ''}`, guidance: 'Press play again to retry.' };
    case 2:
      return { kind: 'decode', code: 'network-error', message: `The clip could not be read from disk${label}${error.message ? `: ${error.message}` : ''}`, guidance: 'Re-open the file; the local copy may be unreadable.' };
    case 3:
      return { kind: 'decode', code: 'decode-failed', message: `This browser cannot decode the video${label}${error.message ? `: ${error.message}` : ''}`, guidance: DECODE_GUIDANCE };
    case 4:
      return { kind: 'decode', code: 'source-not-supported', message: `The container or codec${label} is not playable in this browser`, guidance: DECODE_GUIDANCE };
    default:
      return { kind: 'decode', code: 'media-error', message: `Video playback error${label}${error.message ? `: ${error.message}` : ''}`, guidance: DECODE_GUIDANCE };
  }
}

/**
 * Normalizes any decode/encode/renderer failure into a UI-ready detail. Decode
 * failures (source unplayable) and encode failures (exporter unsupported) stay
 * separate: they have different fixes.
 */
export function describeVideoFailure(error: unknown, context: { codec?: string | null } = {}): VideoFailureDetail {
  if (typeof MediaError !== 'undefined' && error instanceof MediaError) {
    return describeMediaError(error, context.codec) ?? { kind: 'decode', code: 'media-error', message: 'Video playback error', guidance: DECODE_GUIDANCE };
  }
  if (error instanceof VideoCapabilityError) {
    switch (error.code) {
      case 'decode-unavailable':
        return { kind: 'decode', code: error.code, message: error.message, guidance: DECODE_GUIDANCE };
      case 'no-video-track':
        return { kind: 'decode', code: error.code, message: error.message, guidance: 'The file has no readable video track. Re-export or convert the clip and re-import it.' };
      case 'unsupported-codec':
        return { kind: 'encode', code: 'encode-unsupported', message: error.message, guidance: ENCODE_GUIDANCE };
      case 'unsupported-container':
        return { kind: 'encode', code: 'container-unsupported', message: error.message, guidance: ENCODE_GUIDANCE };
      case 'unsupported-audio':
        return { kind: 'encode', code: error.code, message: error.message, guidance: 'Choose AAC re-encode or mute the audio track for this export.' };
    }
  }
  if (error instanceof MemoryBudgetError) {
    return { kind: 'budget', code: error.code, message: error.message, guidance: 'Lower the export resolution or trim the clip to reduce the working set.' };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { kind: 'unknown', code: 'unknown', message, guidance: 'Try again; if it repeats, restart the workspace.' };
}

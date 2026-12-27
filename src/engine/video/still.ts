import { VideoSampleSink } from 'mediabunny';
import type { RenderSettings } from '../pipeline/renderSettings';
import { openVideo } from './asset';
import { VideoCapabilityError } from './errors';
import type { VideoPreviewFrameRenderer } from './preview';

/**
 * Still-frame path (paused playhead): decodes the frame at `timeSec` and runs it
 * through the same graded renderer the live preview and the export use, so a
 * paused frame matches playback and the exported file.
 */

export interface RenderVideoFrameOptions {
  settings: RenderSettings;
  createRenderer: (canvas: HTMLCanvasElement, settings: RenderSettings) => VideoPreviewFrameRenderer;
  /** Long-side cap; omit for the source resolution. */
  maxEdge?: number;
}

export async function renderVideoFrame(file: Blob, timeSec: number, options: RenderVideoFrameOptions): Promise<HTMLCanvasElement> {
  const opened = await openVideo(file);
  let renderer: VideoPreviewFrameRenderer | null = null;
  let staging: HTMLCanvasElement | null = null;
  try {
    if (!opened.meta.canDecode) {
      throw new VideoCapabilityError('decode-unavailable', `This browser cannot decode ${opened.meta.videoCodec}`);
    }
    const sink = new VideoSampleSink(opened.videoTrack);
    const clamped = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0);
    const sample = await sink.getSample(clamped);
    if (!sample) {
      throw new VideoCapabilityError('decode-unavailable', 'No frame could be decoded at this position');
    }
    try {
      const longSide = Math.max(sample.displayWidth, sample.displayHeight);
      const scale = options.maxEdge ? Math.min(1, options.maxEdge / Math.max(1, longSide)) : 1;
      const width = Math.max(2, 2 * Math.round((sample.displayWidth * scale) / 2));
      const height = Math.max(2, 2 * Math.round((sample.displayHeight * scale) / 2));
      staging = document.createElement('canvas');
      staging.width = width;
      staging.height = height;
      const context = staging.getContext('2d', { alpha: false });
      if (!context) throw new Error('2D staging context unavailable for a still video frame');
      // draw() applies rotation and flip metadata.
      sample.draw(context, 0, 0, width, height);
      const target = document.createElement('canvas');
      renderer = options.createRenderer(target, options.settings);
      renderer.resize(width, height);
      await renderer.renderFrame(staging);
      // Copy out so disposing the GL renderer cannot blank the returned canvas.
      const result = document.createElement('canvas');
      result.width = width;
      result.height = height;
      const resultContext = result.getContext('2d');
      if (!resultContext) throw new Error('2D context unavailable for the still result');
      resultContext.drawImage(target, 0, 0);
      return result;
    } finally {
      sample.close();
    }
  } finally {
    renderer?.dispose();
    if (staging) {
      staging.width = 0;
      staging.height = 0;
      staging = null;
    }
    opened.input.dispose();
  }
}
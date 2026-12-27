import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_ADJUSTMENTS } from '../src/types/film';
import { defaultCurves } from '../src/types/curves';
import { DEFAULT_SHARPENING } from '../src/types/sharpening';
import { DEFAULT_CAMERA } from '../src/types/camera';
import { defaultColorMixer } from '../src/types/colorMixer';
import { IDENTITY_GEOMETRY } from '../src/engine/contracts/geometry';
import type { VideoGradeSettings, VideoPreviewSession } from '../src/engine/contracts/video';
import {
  VIDEO_PREVIEW_LADDER,
  createGradedPreviewSession,
  previewSizeFor,
  type PreviewSource,
  type PreviewSourceSample,
  type VideoPreviewFrameRenderer,
  type VideoPreviewStatus,
} from '../src/engine/video/preview';
import { createLivePreviewPlayer, type VideoPreviewFrameEvent } from '../src/engine/video/playback';
import { VideoCapabilityError, describeVideoFailure } from '../src/engine/video/errors';
import type { RenderSettings } from '../src/engine/pipeline/renderSettings';

type DrawCall = [CanvasImageSource, number, number, number, number];

function fakeCanvas() {
  const context = { drawImage: vi.fn() };
  const canvas = {
    width: 0,
    height: 0,
    context,
    getContext: vi.fn(() => context),
  };
  return canvas as unknown as HTMLCanvasElement & { context: typeof context };
}

function gradeSettings(overrides: { filmId?: string; exposure?: number } = {}): VideoGradeSettings {
  return {
    filmId: (overrides.filmId ?? 'FS-001') as VideoGradeSettings['filmId'],
    adjustments: { ...DEFAULT_ADJUSTMENTS, exposure: overrides.exposure ?? 0 },
    curves: defaultCurves(),
    camera: DEFAULT_CAMERA,
    colorMixer: defaultColorMixer(),
    sharpening: DEFAULT_SHARPENING,
    geometry: IDENTITY_GEOMETRY,
    localAdjustments: { enabled: false, groups: [] },
  };
}

interface FakeRenderer {
  renderer: VideoPreviewFrameRenderer;
  canvas: HTMLCanvasElement;
  settings: RenderSettings;
  frames: CanvasImageSource[];
  resized: Array<[number, number]>;
  disposed: boolean;
  gate?: Promise<void>;
}

function createRendererSpy() {
  const created: FakeRenderer[] = [];
  const factory = vi.fn((canvas: HTMLCanvasElement, settings: RenderSettings) => {
    const entry: FakeRenderer = { canvas, settings, frames: [], resized: [], disposed: false, renderer: null as never };
    entry.renderer = {
      async renderFrame(frame) {
        if (entry.gate) await entry.gate;
        entry.frames.push(frame);
      },
      resize(width, height) {
        entry.resized.push([width, height]);
      },
      dispose() {
        entry.disposed = true;
      },
    };
    created.push(entry);
    return entry.renderer;
  });
  return { factory, created };
}

function fakeSource(options: { width?: number; height?: number; canDecode?: boolean; empty?: boolean } = {}) {
  const samples: PreviewSourceSample[] = [];
  const times: number[] = [];
  const draws: DrawCall[] = [];
  const source: PreviewSource & { samples: PreviewSourceSample[]; times: number[]; draws: DrawCall[]; closed: boolean } = {
    width: options.width ?? 1920,
    height: options.height ?? 1080,
    codec: 'avc',
    canDecode: options.canDecode ?? true,
    samples,
    times,
    draws,
    closed: false,
    async sampleAt(timeSec) {
      times.push(timeSec);
      if (options.empty) return null;
      const sample: PreviewSourceSample = {
        draw: (context, x, y, width, height) => {
          draws.push([context.canvas as unknown as CanvasImageSource, x, y, width, height]);
        },
        close: vi.fn(),
      };
      samples.push(sample);
      return sample;
    },
    close() {
      source.closed = true;
    },
  };
  return source;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeVideo(options: { width?: number; height?: number } = {}) {
  const video = {
    currentTime: 0,
    videoWidth: options.width ?? 1920,
    videoHeight: options.height ?? 1080,
    error: null as MediaError | null,
  };
  return video as unknown as HTMLVideoElement & { currentTime: number; error: MediaError | null };
}

function fakeScheduler() {
  let callback: (() => void) | null = null;
  return {
    scheduler: {
      request: vi.fn((next: () => void) => {
        callback = next;
        return 1;
      }),
      cancel: vi.fn(),
    },
    fire() {
      const next = callback;
      callback = null;
      next?.();
    },
    isScheduled() {
      return callback !== null;
    },
  };
}

interface FakeSession {
  session: VideoPreviewSession & { disposed: boolean };
  renderFrameAt: ReturnType<typeof vi.fn>;
  resolveNext: () => void;
  rejectNext: (error: unknown) => void;
  times: number[];
}

function sessionFactory() {
  const calls: number[] = [];
  const sessions: FakeSession[] = [];
  const createSession = vi.fn(async (maxDimension: number) => {
    calls.push(maxDimension);
    let resolve: (value: CanvasImageSource | null) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const times: number[] = [];
    const session = {
      disposed: false,
      renderFrameAt: vi.fn((timeSec: number) => {
        times.push(timeSec);
        return new Promise<CanvasImageSource | null>((res, rej) => {
          resolve = res;
          reject = rej;
        });
      }),
      dispose: vi.fn(() => {
        session.disposed = true;
      }),
    };
    const entry: FakeSession = {
      session,
      renderFrameAt: session.renderFrameAt,
      resolveNext: () => resolve({ width: maxDimension, height: Math.round((maxDimension * 9) / 16) } as unknown as CanvasImageSource),
      rejectNext: (error: unknown) => reject(error),
      times,
    };
    sessions.push(entry);
    return session;
  });
  return { createSession, calls, sessions };
}

describe('preview size and ladder', () => {
  it('caps the long side, keeps aspect and even pixels, never upscales', () => {
    expect(previewSizeFor(1920, 1080, 1280)).toEqual({ width: 1280, height: 720 });
    expect(previewSizeFor(1080, 1920, 1280)).toEqual({ width: 720, height: 1280 });
    expect(previewSizeFor(640, 360, 1280)).toEqual({ width: 640, height: 360 });
    expect(previewSizeFor(3840, 2160, 960)).toEqual({ width: 960, height: 540 });
  });

  it('documents a strictly descending ladder per profile', () => {
    for (const ladder of [VIDEO_PREVIEW_LADDER.desktop, VIDEO_PREVIEW_LADDER.mobile]) {
      expect(ladder[0]).toBeLessThanOrEqual(1280);
      for (let index = 1; index < ladder.length; index += 1) expect(ladder[index]).toBeLessThan(ladder[index - 1]);
    }
    expect(VIDEO_PREVIEW_LADDER.mobile[0]).toBe(960);
  });
});

describe('graded preview session', () => {
  it('renders the graded frame for advancing time at the capped size', async () => {
    const source = fakeSource();
    const { factory, created } = createRendererSpy();
    const canvases: Array<HTMLCanvasElement & { context: { drawImage: ReturnType<typeof vi.fn> } }> = [];
    const session = await createGradedPreviewSession({
      file: new Blob(),
      grade: () => gradeSettings(),
      maxDimension: 1280,
      createCanvas: () => {
        const canvas = fakeCanvas();
        canvases.push(canvas);
        return canvas;
      },
      createRenderer: factory,
      openSource: async () => source,
    });

    expect(created).toHaveLength(1);
    expect(created[0].resized).toEqual([[1280, 720]]);
    const first = await session.renderFrameAt(0.5);
    const second = await session.renderFrameAt(1.5);
    expect(first).toBe(second);
    expect(source.times).toEqual([0.5, 1.5]);
    expect(created[0].frames).toHaveLength(2);
    // staging canvas (first created) receives the decoded frame at preview size
    const staging = canvases[0] as unknown as HTMLCanvasElement;
    expect(source.samples[0].draw).toBeDefined();
    expect(source.draws[0].slice(1)).toEqual([0, 0, 1280, 720]);
    expect(created[0].frames[0]).toBe(staging);
    expect(created[0].frames[1]).toBe(staging);
    expect(source.samples.every((sample) => vi.mocked(sample.close).mock.calls.length === 1)).toBe(true);
    session.dispose();
  });

  it('picks up grade changes on the next frame without recreating the renderer', async () => {
    const source = fakeSource();
    const { factory, created } = createRendererSpy();
    let exposure = 0;
    const session = await createGradedPreviewSession({
      file: new Blob(),
      grade: () => gradeSettings({ exposure }),
      maxDimension: 960,
      createCanvas: () => fakeCanvas(),
      createRenderer: factory,
      openSource: async () => source,
    });

    const settingsBefore = created[0].settings;
    await session.renderFrameAt(0);
    exposure = 1.5;
    await session.renderFrameAt(0.1);
    expect(created).toHaveLength(1);
    expect(created[0].settings).toBe(settingsBefore);
    expect(created[0].settings.adjustments.exposure).toBe(1.5);
    session.dispose();
  });

  it('recreates the renderer when the film (LUT) changes and returns its canvas', async () => {
    const source = fakeSource();
    const { factory, created } = createRendererSpy();
    let filmId = 'FS-001';
    const session = await createGradedPreviewSession({
      file: new Blob(),
      grade: () => gradeSettings({ filmId }),
      maxDimension: 960,
      createCanvas: () => fakeCanvas(),
      createRenderer: factory,
      openSource: async () => source,
    });

    const firstFrame = await session.renderFrameAt(0);
    filmId = 'FS-002';
    const secondFrame = await session.renderFrameAt(0.1);
    expect(created).toHaveLength(2);
    expect(created[0].disposed).toBe(true);
    expect(secondFrame).not.toBe(firstFrame);
    expect(secondFrame).toBe(created[1].canvas);
    expect(created[1].settings.filmId).toBe('FS-002');
    session.dispose();
  });

  it('fails with a decode capability error before any renderer exists', async () => {
    const source = fakeSource({ canDecode: false });
    const { factory } = createRendererSpy();
    await expect(
      createGradedPreviewSession({
        file: new Blob(),
        grade: () => gradeSettings(),
        maxDimension: 1280,
        createCanvas: () => fakeCanvas(),
        createRenderer: factory,
        openSource: async () => source,
      }),
    ).rejects.toMatchObject({ name: 'VideoCapabilityError', code: 'decode-unavailable' });
    expect(factory).not.toHaveBeenCalled();
    expect(source.closed).toBe(true);
  });

  it('returns null when no sample exists at the requested time', async () => {
    const source = fakeSource({ empty: true });
    const { factory } = createRendererSpy();
    const session = await createGradedPreviewSession({
      file: new Blob(),
      grade: () => gradeSettings(),
      maxDimension: 1280,
      createCanvas: () => fakeCanvas(),
      createRenderer: factory,
      openSource: async () => source,
    });
    await expect(session.renderFrameAt(99)).resolves.toBeNull();
    expect(factory.mock.calls.length).toBe(1);
    session.dispose();
  });

  it('serializes concurrent pulls and releases everything on dispose', async () => {
    const source = fakeSource();
    const { factory, created } = createRendererSpy();
    const canvases: Array<HTMLCanvasElement & { context: { drawImage: ReturnType<typeof vi.fn> } }> = [];
    const session = await createGradedPreviewSession({
      file: new Blob(),
      grade: () => gradeSettings(),
      maxDimension: 1280,
      createCanvas: () => {
        const canvas = fakeCanvas();
        canvases.push(canvas);
        return canvas;
      },
      createRenderer: factory,
      openSource: async () => source,
    });
    let release: () => void = () => undefined;
    created[0].gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = session.renderFrameAt(0);
    const second = session.renderFrameAt(0.2);
    await flush();
    expect(source.times).toEqual([0]);
    release();
    await first;
    await second;
    expect(source.times).toEqual([0, 0.2]);

    session.dispose();
    expect(created[0].disposed).toBe(true);
    expect(source.closed).toBe(true);
    expect(canvases.map((canvas) => canvas.width)).toEqual([0, 0]);
    await expect(session.renderFrameAt(0.3)).resolves.toBeNull();
    expect(source.times).toEqual([0, 0.2]);
  });
});

describe('live preview player', () => {
  async function playerWith(overrides: {
    video?: ReturnType<typeof fakeVideo>;
    ladderStart?: number;
    frameBudgetMs?: number;
    now?: () => number;
    getTrim?: () => { startSec: number; endSec: number } | null;
  } = {}) {
    const video = overrides.video ?? fakeVideo();
    const canvas = fakeCanvas();
    const { scheduler, fire, isScheduled } = fakeScheduler();
    const { createSession, calls, sessions } = sessionFactory();
    const statuses: VideoPreviewStatus[] = [];
    const frames: VideoPreviewFrameEvent[] = [];
    const player = createLivePreviewPlayer({
      video,
      canvas,
      createSession,
      scheduler,
      frameBudgetMs: overrides.frameBudgetMs,
      maxLongSide: overrides.ladderStart,
      now: overrides.now,
      getTrim: overrides.getTrim,
      onStatus: (status) => statuses.push(status),
      onFrame: (event) => frames.push(event),
    });
    return { player, video, canvas, fire, isScheduled, calls, sessions, statuses, frames };
  }

  it('renders each presented frame at the playhead and draws it to the display canvas', async () => {
    const { player, video, canvas, fire, sessions, frames } = await playerWith();
    player.start();
    await flush();
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(720);

    fire();
    expect(sessions[0].times).toEqual([0]);
    sessions[0].resolveNext();
    await flush();
    expect(canvas.context.drawImage).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);

    video.currentTime = 0.1;
    fire();
    sessions[0].resolveNext();
    await flush();
    expect(sessions[0].times).toEqual([0, 0.1]);
    expect(canvas.context.drawImage).toHaveBeenCalledTimes(2);
    player.dispose();
  });

  it('drops presented frames instead of queueing while one render is in flight', async () => {
    const { player, fire, sessions, statuses, isScheduled } = await playerWith({ now: () => 2000 });
    player.start();
    await flush();
    fire();
    expect(isScheduled()).toBe(true);
    fire();
    fire();
    expect(sessions[0].renderFrameAt).toHaveBeenCalledTimes(1);
    expect(player.stats().dropped).toBe(2);
    expect(statuses.some((status) => status.kind === 'dropped')).toBe(true);
    sessions[0].resolveNext();
    await flush();
    player.dispose();
  });

  it('steps one rung down the documented ladder when frames stay over budget', async () => {
    let clock = 0;
    const { player, fire, calls, sessions, statuses } = await playerWith({ frameBudgetMs: 20, now: () => clock });
    player.start();
    await flush();
    expect(calls).toEqual([1280]);
    for (let index = 1; index <= 12; index += 1) {
      fire();
      clock += 40;
      sessions[0].resolveNext();
      await flush();
    }
    expect(calls).toEqual([1280, 960]);
    expect(player.stats().stepsDown).toBe(1);
    expect(statuses.some((status) => status.kind === 'resolution' && status.stepsDown === 1)).toBe(true);
    await flush();
    expect(sessions[0].session.disposed).toBe(true);
    expect(player.resolution).toEqual({ width: 960, height: 540 });

    fire();
    sessions[1].resolveNext();
    await flush();
    expect(sessions[1].renderFrameAt).toHaveBeenCalledTimes(1);
    player.dispose();
  });

  it('loops within the trim window instead of rendering past the out point', async () => {
    const { player, video, fire, sessions } = await playerWith({ getTrim: () => ({ startSec: 0.5, endSec: 2 }) });
    player.start();
    await flush();
    video.currentTime = 2;
    fire();
    expect(video.currentTime).toBe(0.5);
    expect(player.stats().loops).toBe(1);
    expect(sessions[0].renderFrameAt).not.toHaveBeenCalled();
    player.dispose();
  });

  it('separates decode failures from renderer failures', async () => {
    const decode = await playerWith();
    decode.player.start();
    await flush();
    decode.fire();
    decode.sessions[0].rejectNext(new VideoCapabilityError('decode-unavailable', 'This browser cannot decode avc'));
    await flush();
    const decodeStatus = decode.statuses.find((status) => status.kind === 'decode-error');
    expect(decodeStatus?.failure?.kind).toBe('decode');
    expect(decode.player.active).toBe(false);

    const renderer = await playerWith();
    renderer.player.start();
    await flush();
    renderer.fire();
    renderer.sessions[0].rejectNext(new Error('WebGL context lost'));
    await flush();
    const rendererStatus = renderer.statuses.find((status) => status.kind === 'renderer-error');
    expect(rendererStatus?.failure?.kind).toBe('unknown');
    expect(rendererStatus?.detail).toContain('WebGL context lost');
  });

  it('reports an unplayable source through the media error mapping', async () => {
    const { player, video, fire, statuses } = await playerWith();
    player.start();
    await flush();
    video.error = { code: 4, message: 'no supported source' } as MediaError;
    fire();
    const status = statuses.find((next) => next.kind === 'decode-error');
    expect(status?.failure?.kind).toBe('decode');
    expect(status?.failure?.code).toBe('source-not-supported');
    expect(status?.failure?.guidance).toContain('H.264');
    expect(player.active).toBe(false);
    player.dispose();
  });

  it('disposes the session and canvas without drawing late frames', async () => {
    const { player, canvas, fire, sessions } = await playerWith();
    player.start();
    await flush();
    fire();
    player.dispose();
    expect(sessions[0].session.disposed).toBe(true);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    sessions[0].resolveNext();
    await flush();
    expect(canvas.context.drawImage).not.toHaveBeenCalled();
    player.start();
    expect(player.active).toBe(false);
  });
});

describe('failure detail separation', () => {
  it('keeps decode guidance apart from encode guidance', () => {
    const decode = describeVideoFailure(new VideoCapabilityError('decode-unavailable', 'cannot decode vp9'));
    const encode = describeVideoFailure(new VideoCapabilityError('unsupported-codec', 'vp9 encode missing'));
    expect(decode.kind).toBe('decode');
    expect(encode.kind).toBe('encode');
    expect(encode.code).toBe('encode-unsupported');
    expect(decode.guidance).not.toBe(encode.guidance);
  });
});
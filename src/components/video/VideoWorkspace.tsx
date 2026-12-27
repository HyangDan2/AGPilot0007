import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X, SlidersHorizontal } from 'lucide-react';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { useEditorStore } from '../../stores/editorStore';
import { VideoGradeSliders } from './VideoGradeSliders';
import { FILM_LIST } from '../../films/registry';
import { getAssetUrl } from '../../utils/assets';
import { triggerSafeDownload } from '../../engine/export/imageExporter';
import { getVideoEngine, type VideoAudioMode, type VideoCapabilities, type VideoContainer, type VideoCodec, type VideoExportHandle, type VideoExportProgress, type VideoExportSettings, type VideoResolution } from './engine';
import { bindQ03VideoEngine, startQ03LivePreview } from './q03Engine';
import type { VideoPreviewPlayer } from '../../engine/video/playback';
import type { VideoTrim } from '../../engine/contracts/video';
import { isMobileProfile, memoryGuard, probeVideoCapabilities, resolutionPixels } from './capabilities';
import { clampTrim, formatTime, frameStep, loopTime, trimFraction } from './timeline';

bindQ03VideoEngine();

type Phase = VideoExportProgress['phase'];
const PHASES: Phase[] = ['decode', 'render', 'encode', 'mux'];
const CODE_FOR_CONTAINER: Record<VideoContainer, VideoCodec> = { mp4: 'avc', webm: 'vp9' };

function classifyError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return 'Export cancelled.';
  const name = (error as { name?: string })?.name ?? '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'MemoryBudgetError' || /memory|budget/i.test(message)) return `Not enough memory for this export. Lower the resolution or trim the clip. (${message})`;
  if (name === 'NotSupportedError' || /unsupported|codec/i.test(message)) return `This codec or container is not supported on this device. (${message})`;
  return `Export failed: ${message}`;
}

function CapabilityBadge({ label, supported }: { label: string; supported: boolean }) {
  return (
    <span
      data-testid="video-capability"
      data-capability={label}
      data-supported={supported ? 'true' : 'false'}
      className={`rounded-full border px-2 py-0.5 text-[10px] ${supported ? 'border-emerald-400/60 text-emerald-300' : 'border-red-400/50 text-red-300'}`}
    >
      {label.toUpperCase()} {supported ? 'ready' : 'unsupported'}
    </span>
  );
}

/**
 * CP4-04 video workspace: native <video> playback over a local object URL,
 * trim/frame-step UI, export settings gated by capability probes, and the
 * decode/render/encode/mux progress surface. Grading is one debounced frame at
 * the playhead; the full grade applies at export (documented CP4 limitation).
 */
export function VideoWorkspace() {
  const activeId = useWorkspaceStore((state) => state.activeVideoId);
  const entry = useWorkspaceStore((state) => state.entries.find((item) => item.id === state.activeVideoId)
    ?? (state.standaloneVideo?.id === state.activeVideoId ? state.standaloneVideo : undefined));
  const closeVideo = useWorkspaceStore((state) => state.closeVideo);
  const setVideoMeta = useWorkspaceStore((state) => state.setVideoMeta);
  const activeFilmId = useEditorStore((state) => state.activeFilmId);
  const activePresetId = useEditorStore((state) => state.activePresetId);
  const setFilm = useEditorStore((state) => state.setFilm);
  // Subscribed so the paused graded frame re-renders when a grade slider moves.
  const adjustments = useEditorStore((state) => state.adjustments);

  const videoRef = useRef<HTMLVideoElement>(null);
  const gradeCanvasRef = useRef<HTMLCanvasElement>(null);
  const playerRef = useRef<VideoPreviewPlayer | null>(null);
  const trimRef = useRef<VideoTrim | null>(null);
  const handleRef = useRef<VideoExportHandle | null>(null);
  const cancelRequested = useRef(false);
  const touchedTrim = useRef(false);
  const fileRef = useRef<File | null>(null);
  /** Incremented per session so callbacks from a closed/previous session can't write state. */
  const sessionRef = useRef(0);

  const [url, setUrl] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [trimIn, setTrimIn] = useState(0);
  const [trimOut, setTrimOut] = useState(0);
  const [fps, setFps] = useState(30);
  const [container, setContainer] = useState<VideoContainer>('mp4');
  const [codec, setCodec] = useState<VideoCodec>('avc');
  const [audioMode, setAudioMode] = useState<VideoAudioMode>('passthrough');
  const [resolution, setResolution] = useState<VideoResolution>('source');
  const [bitrateMbps, setBitrateMbps] = useState(8);
  const [capabilities, setCapabilities] = useState<VideoCapabilities | null>(null);
  const [progress, setProgress] = useState<VideoExportProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gradeState, setGradeState] = useState<'idle' | 'rendered' | 'unavailable'>('idle');
  const [compareMode, setCompareMode] = useState<'graded' | 'original'>('graded');
  const [playbackError, setPlaybackError] = useState(false);
  const [gradeOpen, setGradeOpen] = useState(false);
  const mobile = useMemo(() => isMobileProfile(), []);

  const entryId = entry?.id;
  const getFile = entry?.getFile;
  // The workspace is mounted once for the app lifetime, so this effect must also
  // run when the session closes (activeId null): otherwise the previous clip's
  // trim/preview state leaks into a same-clip reopen.
  useEffect(() => {
    sessionRef.current += 1;
    handleRef.current?.cancel();
    handleRef.current = null;
    playerRef.current?.dispose();
    playerRef.current = null;
    cancelRequested.current = false;
    fileRef.current = null;
    touchedTrim.current = false;
    setUrl(null);
    setDuration(0);
    setCurrentTime(0);
    setPlaying(false);
    setTrimIn(0);
    setTrimOut(0);
    setProgress(null);
    setRunning(false);
    setDone(false);
    setError(null);
    setGradeState('idle');
    setCompareMode('graded');
    setPlaybackError(false);
    setGradeOpen(false);
    if (!entryId || !getFile) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    void getFile().then((file) => {
      if (cancelled) return;
      fileRef.current = file;
      objectUrl = URL.createObjectURL(file);
      setUrl(objectUrl);
    }).catch((loadError) => {
      if (!cancelled) setError(`Could not read the video file: ${String(loadError)}`);
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [activeId, entryId, getFile]);

  useEffect(() => {
    // No session means no probe: at boot this effect must not touch the engine,
    // or the lazy video chunk (mediabunny) loads for photo-only users.
    if (!activeId) return;
    let cancelled = false;
    const engine = getVideoEngine();
    const probe = engine ? engine.probe() : probeVideoCapabilities();
    void probe.then((next) => {
      if (cancelled) return;
      setCapabilities(next);
      setContainer((current) => (next.containers[current] ? current : next.containers.mp4 ? 'mp4' : 'webm'));
    }).catch(() => {
      if (!cancelled) setCapabilities({ canDecode: false, encoders: { avc: false, vp9: false }, containers: { mp4: false, webm: false }, audioPassthrough: false });
    });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  useEffect(() => () => {
    handleRef.current?.cancel();
    handleRef.current = null;
    playerRef.current?.dispose();
    playerRef.current = null;
  }, []);

  useEffect(() => {
    setCodec(CODE_FOR_CONTAINER[container]);
  }, [container]);

  useEffect(() => {
    if (capabilities && audioMode === 'passthrough' && !capabilities.audioPassthrough) setAudioMode('none');
  }, [audioMode, capabilities]);

  const trim = clampTrim(trimIn, trimOut, duration, fps);
  trimRef.current = trim;

  const seekTo = useCallback((time: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(time)) return;
    video.currentTime = Math.min(Math.max(0, time), Math.max(0, duration));
    // Drop any in-flight graded frame at the old playhead; the live player
    // resumes on its own frame callback so scrubbing during playback stays real-time.
    const player = playerRef.current;
    if (player) {
      player.stop();
      if (playing) player.start();
    }
    setCurrentTime(video.currentTime);
  }, [duration, playing]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      if (video.currentTime < trim.startSec || video.currentTime >= trim.endSec) video.currentTime = trim.startSec;
      void video.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    } else {
      video.pause();
      setPlaying(false);
    }
  }, [trim.endSec, trim.startSec]);

  const onTimeUpdate = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const looped = playing ? loopTime(video.currentTime, trim) : video.currentTime;
    if (looped !== video.currentTime) {
      video.currentTime = looped;
      return;
    }
    setCurrentTime(video.currentTime);
  }, [playing, trim]);

  const onLoadedMetadata = useCallback(() => {
    const video = videoRef.current;
    if (!video || !entry) return;
    const total = Number.isFinite(video.duration) ? video.duration : 0;
    setDuration(total);
    setVideoMeta(entry.id, { durationSec: total, width: video.videoWidth, height: video.videoHeight });
    if (!touchedTrim.current) {
      setTrimIn(0);
      setTrimOut(total);
    }
  }, [entry, setVideoMeta]);

  const adjustTrim = useCallback((which: 'in' | 'out', value: number) => {
    touchedTrim.current = true;
    const next = clampTrim(which === 'in' ? value : trimIn, which === 'out' ? value : trimOut, duration, fps);
    setTrimIn(next.startSec);
    setTrimOut(next.endSec);
  }, [duration, fps, trimIn, trimOut]);

  const stepTrim = useCallback((which: 'in' | 'out', direction: 1 | -1) => {
    adjustTrim(which, frameStep(which === 'in' ? trimIn : trimOut, fps, direction, duration));
  }, [adjustTrim, duration, fps, trimIn, trimOut]);

  const startExport = useCallback(async () => {
    const engine = getVideoEngine();
    const file = fileRef.current;
    if (!engine || !file || !entry) return;
    const out = resolutionPixels(resolution, entry.video?.width ?? 0, entry.video?.height ?? 0);
    const guard = memoryGuard(out.width, out.height, (navigator as { deviceMemory?: number }).deviceMemory ? (navigator as { deviceMemory?: number }).deviceMemory! * 1024 : 4096);
    if (!guard.ok) {
      setError(`Not enough memory for this export (${Math.round(guard.bytes / 1024 / 1024)} MB needed, ${Math.round(guard.budgetBytes / 1024 / 1024)} MB budget). Lower the resolution or trim the clip.`);
      setDone(false);
      return;
    }
    setError(null);
    setDone(false);
    setRunning(true);
    cancelRequested.current = false;
    const session = sessionRef.current;
    setProgress({ phase: 'decode', framesDone: 0, framesTotal: 0 });
    const editor = useEditorStore.getState();
    const settings: VideoExportSettings = {
      container,
      videoCodec: codec,
      audioMode,
      resolution,
      bitrateMbps,
      fps,
      trim: { startSec: trim.startSec, endSec: trim.endSec },
    };
    try {
      const handle = await engine.exportVideo({
        file,
        settings,
        grade: {
          filmId: editor.activeFilmId,
          adjustments: editor.adjustments,
          curves: editor.curves,
          camera: editor.camera,
          colorMixer: editor.colorMixer,
          sharpening: editor.sharpening,
          geometry: editor.geometry,
          optical: editor.optical ?? undefined,
          localAdjustments: editor.localAdjustments,
        },
      });
      if (sessionRef.current !== session) {
        handle.cancel();
        return;
      }
      handleRef.current = handle;
      const unsubscribe = handle.onProgress((next) => {
        if (sessionRef.current === session) setProgress(next);
      });
      if (cancelRequested.current) handle.cancel();
      handle.promise.then(({ blob, filename }) => {
        if (sessionRef.current !== session) return;
        triggerSafeDownload(blob, filename);
        setDone(true);
      }).catch((exportError) => {
        if (sessionRef.current === session) setError(classifyError(exportError));
      }).finally(() => {
        unsubscribe();
        if (handleRef.current === handle) handleRef.current = null;
        if (sessionRef.current === session) setRunning(false);
      });
    } catch (exportError) {
      if (sessionRef.current === session) {
        setError(classifyError(exportError));
        setRunning(false);
      }
    }
  }, [audioMode, bitrateMbps, codec, container, entry, fps, resolution, trim.endSec, trim.startSec]);

  const cancelExport = useCallback(() => {
    cancelRequested.current = true;
    handleRef.current?.cancel();
  }, []);

  // Live graded playback: one player per clip session. Grades come from the
  // same EditorStore slice as photos (q03Engine reads it per presented frame).
  useEffect(() => {
    if (!playing || compareMode === 'original') {
      playerRef.current?.stop();
      return;
    }
    const video = videoRef.current;
    const canvas = gradeCanvasRef.current;
    const file = fileRef.current;
    if (!video || !canvas || !file) return;
    const existing = playerRef.current;
    if (existing) {
      existing.start();
      return;
    }
    const session = sessionRef.current;
    let cancelled = false;
    void startQ03LivePreview({
      file,
      video,
      canvas,
      getTrim: () => trimRef.current,
      profile: mobile ? 'mobile' : 'desktop',
      onStatus: (status) => {
        if (sessionRef.current !== session) return;
        if (status.kind === 'started' || status.kind === 'resolution') setGradeState('rendered');
      },
    }).then((player) => {
      if (cancelled || sessionRef.current !== session) {
        player.dispose();
        return;
      }
      playerRef.current = player;
      player.start();
    }).catch(() => {
      // Grading is additive: ungraded playback keeps working if the engine fails.
    });
    return () => {
      cancelled = true;
    };
  }, [playing, mobile, compareMode]);

  useEffect(() => {
    if (playing) return;
    const engine = getVideoEngine();
    const file = fileRef.current;
    if (!engine?.renderFrame) {
      setGradeState('unavailable');
      return;
    }
    // The clip is still loading; the effect re-runs when `url` arrives.
    if (!file) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const editor = useEditorStore.getState();
      void engine.renderFrame!({
        file,
        timeSec: currentTime,
        grade: {
          filmId: editor.activeFilmId,
          adjustments: editor.adjustments,
          curves: editor.curves,
          camera: editor.camera,
          colorMixer: editor.colorMixer,
          sharpening: editor.sharpening,
          geometry: editor.geometry,
          optical: editor.optical ?? undefined,
          localAdjustments: editor.localAdjustments,
        },
      }).then((frame) => {
        if (cancelled || !frame) return;
        const canvas = gradeCanvasRef.current;
        if (!canvas) return;
        canvas.width = 'width' in frame ? frame.width : 0;
        canvas.height = 'height' in frame ? frame.height : 0;
        canvas.getContext('2d')?.drawImage(frame, 0, 0);
        setGradeState('rendered');
      }).catch(() => {
        if (!cancelled) setGradeState('unavailable');
      });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeFilmId, activePresetId, currentTime, playing, url, adjustments]);

  if (!activeId || !entry) return null;

  const engineReady = getVideoEngine() !== null;
  const codecSupported = codec === 'avc' ? (capabilities?.encoders.avc ?? false) : (capabilities?.encoders.vp9 ?? false);
  const containerSupported = capabilities?.containers[container] ?? false;
  const audioDisabled = audioMode === 'passthrough' && !(capabilities?.audioPassthrough ?? false);
  const sourceHeight = entry.video?.height ?? 0;
  const limitedResolution = mobile && sourceHeight > 1080 && resolution === 'source';
  const canExport = engineReady && (capabilities?.canDecode ?? false) && codecSupported && containerSupported && !audioDisabled && !running && duration > 0 && !limitedResolution;
  const phase = progress?.phase ?? null;
  const playbackGuidance = playbackError
    ? `This browser could not decode “${entry.name}”. Try Chrome or Edge on desktop, or convert the clip to MP4 (H.264) or WebM (VP9) and open it again.`
    : null;
  const decodeGuidance = capabilities && !capabilities.canDecode
    ? 'This browser cannot decode video for export (no WebCodecs decoder). Open the clip in the latest Chrome or Edge, or convert it to MP4 (H.264) / WebM (VP9).'
    : null;
  const formatGuidance = capabilities && capabilities.canDecode && (!containerSupported || !codecSupported)
    ? `Export as ${container.toUpperCase()} with ${codec === 'avc' ? 'H.264 (AVC)' : 'VP9'} is unavailable on this device. Choose ${codec === 'avc' ? 'WebM / VP9' : 'MP4 / H.264'} or use the latest Chrome or Edge.`
    : null;
  const guidance = playbackGuidance ?? decodeGuidance ?? formatGuidance ?? (audioDisabled ? 'Audio passthrough is unavailable here. Choose AAC re-encode or Mute below.' : null);

  return (
    <div data-testid="video-workspace" role="dialog" aria-modal="false" aria-label="Video workspace" className="fixed inset-0 z-[45] flex flex-col bg-[var(--ui-bg-0d1119)]/98 p-3 text-[color:var(--ui-text-slate200)] sm:p-4">
      <div className="mb-2 flex shrink-0 items-center justify-between sm:mb-3">
        <div className="min-w-0">
          <h2 className="truncate font-semibold">{entry.name}</h2>
          <p className="text-xs text-[color:var(--ui-text-slate400)]">
            {entry.video?.width ?? '—'} × {entry.video?.height ?? '—'} · {formatTime(duration)} · trim {formatTime(trim.startSec)}–{formatTime(trim.endSec)}
            {mobile ? ' · mobile limits on' : ''}
          </p>
        </div>
        <button type="button" aria-label="Close video workspace" onClick={() => { handleRef.current?.cancel(); closeVideo(); }}><X className="h-5 w-5" /></button>
      </div>

      {/* Same FILM_LIST + EditorStore film state as photos: one grade, one selector. */}
      <div data-testid="video-film-strip" aria-label="Film profile" className="mb-2 flex shrink-0 gap-2 overflow-x-auto pb-1 sm:mb-3">
        {FILM_LIST.map((profile) => {
          const selected = activeFilmId === profile.id && !activePresetId;
          return (
            <button
              key={profile.id}
              type="button"
              data-testid={`video-film-${profile.id}`}
              data-active={selected ? 'true' : 'false'}
              aria-pressed={selected}
              aria-label={`Film ${profile.name}`}
              onClick={() => setFilm(profile.id)}
              className={`flex shrink-0 items-center gap-2 rounded-lg border p-1.5 pr-2.5 text-left transition-colors ${selected ? 'border-amber-500/80 bg-amber-600/20 text-[color:var(--ui-text-amber-300)] ring-1 ring-amber-500/50' : 'border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-141822)] text-[color:var(--ui-text-slate300)] hover:bg-[var(--ui-bg-181d2a)]'}`}
            >
              <span className="relative flex h-7 w-9 shrink-0 items-center justify-center overflow-hidden rounded border border-[color:var(--ui-border-2b3548)] bg-black">
                <span className="text-[8px] font-mono text-[color:var(--ui-text-slate500)]">FS</span>
                <img src={getAssetUrl(`thumbnails/${profile.id}.jpg`)} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-cover" onError={(event) => { (event.currentTarget as HTMLElement).style.display = 'none'; }} />
              </span>
              <span className="min-w-0">
                <span className="block text-[9px] font-mono font-bold text-[color:var(--ui-text-amber-400)]">{profile.id}</span>
                <span className="block truncate text-[10px] font-semibold">{profile.name}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex shrink-0 flex-col gap-3 lg:min-h-0">
          <div className="relative flex min-h-[220px] items-center justify-center overflow-hidden rounded-lg bg-black">
            {url ? (
              <video
                ref={videoRef}
                data-testid="video-player"
                src={url}
                className="max-h-[60vh] w-full object-contain"
                onLoadedMetadata={onLoadedMetadata}
                onTimeUpdate={onTimeUpdate}
                onEnded={() => setPlaying(false)}
                onPause={() => setPlaying(false)}
                onPlay={() => setPlaying(true)}
                onError={() => setPlaybackError(true)}
                playsInline
              />
            ) : (
              <p className="text-xs text-[color:var(--ui-text-slate400)]">Loading video…</p>
            )}
            <canvas ref={gradeCanvasRef} data-testid="video-graded-preview" data-state={gradeState} className={gradeState === 'rendered' && compareMode === 'graded' ? 'absolute inset-0 m-auto max-h-[60vh] w-full object-contain' : 'hidden'} />
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button type="button" data-testid="video-play" aria-label={playing ? 'Pause video' : 'Play video'} onClick={togglePlay} disabled={!url} className="rounded border border-[color:var(--ui-border-slate600)] px-3 py-1 font-semibold hover:border-amber-400">{playing ? 'Pause' : 'Play'}</button>
            <button type="button" aria-label="Previous frame" onClick={() => seekTo(frameStep(currentTime, fps, -1, duration))} className="rounded border border-[color:var(--ui-border-slate600)] px-2 py-1">−1f</button>
            <button type="button" aria-label="Next frame" onClick={() => seekTo(frameStep(currentTime, fps, 1, duration))} className="rounded border border-[color:var(--ui-border-slate600)] px-2 py-1">+1f</button>
            <span data-testid="video-time" className="tabular-nums text-[color:var(--ui-text-slate300)]">{formatTime(currentTime)} / {formatTime(duration)}</span>
            <button type="button" data-testid="video-grade-toggle" aria-expanded={gradeOpen} aria-controls="video-grade-sheet" onClick={() => setGradeOpen((open) => !open)} className="flex items-center gap-1 rounded border border-[color:var(--ui-border-slate600)] px-2 py-1 font-semibold hover:border-amber-400 lg:hidden">
              <SlidersHorizontal className="h-3.5 w-3.5" /> Light &amp; Color
            </button>
            <div data-testid="video-compare" role="group" aria-label="Preview compare" className="ml-auto flex items-center gap-0.5 rounded border border-[color:var(--ui-border-slate600)] p-0.5">
              <button
                type="button"
                data-testid="video-compare-graded"
                aria-pressed={compareMode === 'graded'}
                onClick={() => setCompareMode('graded')}
                title="Show the graded film look"
                className={`rounded px-2 py-0.5 font-semibold ${compareMode === 'graded' ? 'bg-amber-600 text-white' : 'text-[color:var(--ui-text-slate300)]'}`}
              >
                Graded
              </button>
              <button
                type="button"
                data-testid="video-compare-original"
                aria-pressed={compareMode === 'original'}
                onClick={() => setCompareMode('original')}
                title="Show the untouched source video"
                className={`rounded px-2 py-0.5 font-semibold ${compareMode === 'original' ? 'bg-amber-600 text-white' : 'text-[color:var(--ui-text-slate300)]'}`}
              >
                Original
              </button>
            </div>
          </div>

          <input
            data-testid="video-scrub"
            aria-label="Scrub video"
            type="range"
            min={0}
            max={Math.max(0.001, duration)}
            step={0.01}
            value={Math.min(currentTime, Math.max(0.001, duration))}
            onChange={(event) => seekTo(Number(event.target.value))}
            className="w-full"
          />

          <div className="rounded border border-[color:var(--ui-border-slate700)] p-3 text-xs">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold">Trim</span>
              <span data-testid="video-trim-summary" className="tabular-nums text-[color:var(--ui-text-slate400)]">{trim.startSec.toFixed(2)}s – {trim.endSec.toFixed(2)}s · {(trim.endSec - trim.startSec).toFixed(2)}s · {Math.max(1, Math.round((trim.endSec - trim.startSec) * fps))} frames @ {fps}fps</span>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" aria-label="Trim in previous frame" onClick={() => stepTrim('in', -1)} className="rounded border px-2 py-1">−1f</button>
              <input
                data-testid="video-trim-in"
                aria-label="Trim in"
                type="range"
                min={0}
                max={Math.max(0.001, duration)}
                step={1 / Math.max(1, fps)}
                value={trimFraction(trim.startSec, duration) * Math.max(0.001, duration)}
                onChange={(event) => adjustTrim('in', Number(event.target.value))}
                className="flex-1"
              />
              <button type="button" aria-label="Trim in next frame" onClick={() => stepTrim('in', 1)} className="rounded border px-2 py-1">+1f</button>
              <span className="w-16 text-right tabular-nums">{trim.startSec.toFixed(2)}s</span>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <button type="button" aria-label="Trim out previous frame" onClick={() => stepTrim('out', -1)} className="rounded border px-2 py-1">−1f</button>
              <input
                data-testid="video-trim-out"
                aria-label="Trim out"
                type="range"
                min={0}
                max={Math.max(0.001, duration)}
                step={1 / Math.max(1, fps)}
                value={trimFraction(trim.endSec, duration) * Math.max(0.001, duration)}
                onChange={(event) => adjustTrim('out', Number(event.target.value))}
                className="flex-1"
              />
              <button type="button" aria-label="Trim out next frame" onClick={() => stepTrim('out', 1)} className="rounded border px-2 py-1">+1f</button>
              <span className="w-16 text-right tabular-nums">{trim.endSec.toFixed(2)}s</span>
            </div>
          </div>
        </div>

        <aside className="flex shrink-0 flex-col gap-3 text-xs">
          <details open data-testid="video-grade-section" className="hidden rounded border border-[color:var(--ui-border-slate700)] p-2 lg:block">
            <summary className="cursor-pointer text-xs font-semibold text-[color:var(--ui-text-slate200)]">Light &amp; Color</summary>
            <div className="pt-2"><VideoGradeSliders /></div>
          </details>
          <div>
            <p className="mb-1 font-semibold">Device support</p>
            <div data-testid="video-capabilities" className="flex flex-wrap gap-1">
              <CapabilityBadge label="mp4" supported={capabilities?.containers.mp4 ?? false} />
              <CapabilityBadge label="webm" supported={capabilities?.containers.webm ?? false} />
              <CapabilityBadge label="avc" supported={capabilities?.encoders.avc ?? false} />
              <CapabilityBadge label="vp9" supported={capabilities?.encoders.vp9 ?? false} />
              <CapabilityBadge label="audio" supported={capabilities?.audioPassthrough ?? false} />
            </div>
            {guidance && (
              <p role="alert" data-testid="video-codec-guidance" className="mt-2 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-[10px] leading-relaxed text-[color:var(--ui-text-amber-300)]">
                {guidance}
              </p>
            )}
          </div>

          <label className="flex flex-col gap-1">Container
            <select data-testid="video-container" value={container} disabled={running} onChange={(event) => setContainer(event.target.value as VideoContainer)} className="bg-[var(--ui-bg-111722)] p-1">
              <option value="mp4" disabled={!(capabilities?.containers.mp4 ?? false)}>MP4</option>
              <option value="webm" disabled={!(capabilities?.containers.webm ?? false)}>WebM</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">Codec
            <select data-testid="video-codec" value={codec} disabled={running} onChange={(event) => setCodec(event.target.value as VideoCodec)} className="bg-[var(--ui-bg-111722)] p-1">
              <option value="avc" disabled={!(capabilities?.encoders.avc ?? false)}>H.264 (AVC)</option>
              <option value="vp9" disabled={!(capabilities?.encoders.vp9 ?? false)}>VP9</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">Audio
            <select data-testid="video-audio" value={audioMode} disabled={running} onChange={(event) => setAudioMode(event.target.value as VideoAudioMode)} className="bg-[var(--ui-bg-111722)] p-1">
              <option value="passthrough" disabled={!(capabilities?.audioPassthrough ?? false)}>Passthrough (no re-encode)</option>
              <option value="aac">AAC re-encode</option>
              <option value="none">Mute</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">Resolution
            <select data-testid="video-resolution" value={resolution} disabled={running} onChange={(event) => setResolution(event.target.value as VideoResolution)} className="bg-[var(--ui-bg-111722)] p-1">
              <option value="source" disabled={mobile && sourceHeight > 1080}>Source{sourceHeight > 1080 ? ` (${entry.video?.width}×${sourceHeight})` : ''}</option>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">Bitrate (Mbps)
            <input data-testid="video-bitrate" type="number" min={1} max={80} value={bitrateMbps} disabled={running} onChange={(event) => setBitrateMbps(Math.min(80, Math.max(1, Number(event.target.value) || 1)))} className="bg-[var(--ui-bg-111722)] p-1" />
          </label>
          <label className="flex flex-col gap-1">Frame rate
            <select data-testid="video-fps" value={fps} disabled={running} onChange={(event) => setFps(Number(event.target.value))} className="bg-[var(--ui-bg-111722)] p-1">
              <option value={24}>24 fps</option>
              <option value={30}>30 fps</option>
              <option value={60}>60 fps</option>
            </select>
          </label>

          {limitedResolution && (
            <p role="alert" data-testid="video-mobile-limit" className="text-[color:var(--ui-text-amber-400)]">Mobile devices export at 1080p or lower. Choose a resolution to continue.</p>
          )}
          {mobile && (
            <p data-testid="video-mobile-guard" className="text-[color:var(--ui-text-slate400)]">Mobile memory guard: exports are checked against the device budget before starting.</p>
          )}
          {!capabilities && (
            <p data-testid="video-engine-loading" className="text-[color:var(--ui-text-slate400)]">Loading the video engine…</p>
          )}
          {!engineReady && (
            <p data-testid="video-engine-missing" className="text-[color:var(--ui-text-amber-400)]">Video engine not loaded yet. Timeline and trim work now; export enables once the video engine is connected.</p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" data-testid="video-export" onClick={startExport} disabled={!canExport} className="rounded bg-amber-600 px-3 py-1.5 font-semibold text-white disabled:opacity-40">{done ? 'Export again' : 'Export video'}</button>
            {running && <button type="button" data-testid="video-cancel" onClick={cancelExport} className="rounded border border-red-400/60 px-2 py-1 text-red-300">Cancel</button>}
            {error && !running && <button type="button" data-testid="video-retry" onClick={startExport} disabled={!canExport} className="rounded border border-amber-400/60 px-2 py-1 text-amber-300">Retry</button>}
          </div>

          {(running || progress) && (
            <div data-testid="video-progress" data-phase={phase ?? ''} className="rounded border border-[color:var(--ui-border-slate700)] p-2">
              <div className="mb-1 flex flex-wrap gap-1">
                {PHASES.map((item) => (
                  <span key={item} data-testid={`video-phase-${item}`} data-active={item === phase ? 'true' : 'false'} className={item === phase ? 'text-amber-300' : 'text-[color:var(--ui-text-slate500)]'}>{item}</span>
                ))}
              </div>
              <p className="tabular-nums text-[color:var(--ui-text-slate300)]">{progress?.framesTotal ? `${progress.framesDone}/${progress.framesTotal} frames` : 'Preparing…'}</p>
            </div>
          )}

          {error && <p role="alert" data-testid="video-error" className="text-red-300">{error}</p>}
          {done && !error && <p data-testid="video-done" className="text-emerald-300">Export saved to downloads.</p>}
        </aside>
      </div>

      {gradeOpen && (
        <div id="video-grade-sheet" data-testid="video-grade-sheet" className="fixed inset-x-0 bottom-0 z-10 max-h-[55vh] overflow-y-auto rounded-t-2xl border-t border-[color:var(--ui-border-303641)] bg-[var(--ui-bg-11141c)] p-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] shadow-2xl lg:hidden">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-[color:var(--ui-text-slate200)]">Light &amp; Color</span>
            <button type="button" aria-label="Close grade panel" onClick={() => setGradeOpen(false)}><X className="h-4 w-4" /></button>
          </div>
          <VideoGradeSliders />
        </div>
      )}
    </div>
  );
}

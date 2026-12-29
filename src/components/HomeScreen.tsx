import React, { useRef, useState } from 'react';
import {
  Aperture,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Crop,
  Film,
  FolderKanban,
  Image as ImageIcon,
  Layers,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  Upload,
  Wand2,
} from 'lucide-react';
import { openPhotoChooser } from '../stores/uiStore';
import { getMargarinePreset } from '../presets/margarine';
import { RAW_FILE_ACCEPT, decodeEditorImage, useEditorStore } from '../stores/editorStore';
import { isWorkspaceVideo, VIDEO_FILE_ACCEPT } from '../engine/image/workspace';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { FILM_LIST, FILM_PROFILES } from '../films/registry';
import { decodeImageFile } from '../engine/image/decoder';
import { getAssetUrl } from '../utils/assets';
import { FilmId } from '../types/film';

interface CapabilityItem {
  title: string;
  detail: string;
  icon: React.ComponentType<{ className?: string }>;
  accentClass: string;
}

const CAPABILITY_MATRIX: CapabilityItem[] = [
  {
    title: '9 Film Profiles + RETRO 90 & Margarine',
    detail: '33³ 3D LUTs with calibrated grain, date imprint & signature presets',
    icon: Film,
    accentClass: 'text-[color:var(--ui-text-amber-400)] bg-amber-500/10 border-amber-500/20',
  },
  {
    title: 'Pro Develop & 3-Way Color Grading',
    detail: 'Presence, Tone Curves, Color Lab, Post-Crop Vignette',
    icon: Sliders,
    accentClass: 'text-[color:var(--ui-text-blue-400)] bg-blue-500/10 border-blue-500/20',
  },
  {
    title: 'Crop, Transform & Guided Upright',
    detail: 'Aspect presets, 90° rotate, projective upright',
    icon: Crop,
    accentClass: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
  },
  {
    title: 'AI Local Masks v2 & Gradients',
    detail: 'Subject, Semantic 6-class, Object GrabCut, Linear/Radial Gradient, Brush',
    icon: Wand2,
    accentClass: 'text-[color:var(--ui-text-amber-300)] bg-amber-500/10 border-amber-500/20',
  },
  {
    title: 'AI Subject & Depth Lens Blur',
    detail: 'On-device ONNX WebGPU/WASM, zero cloud upload',
    icon: Aperture,
    accentClass: 'text-sky-400 bg-sky-500/10 border-sky-500/20',
  },
  {
    title: 'RAW Develop, Video & Library Culling',
    detail: '27 RAW formats, WebCodecs video grading, Grid/Ratings/Flags, Batch Export',
    icon: FolderKanban,
    accentClass: 'text-violet-400 bg-violet-500/10 border-violet-500/20',
  },
  {
    title: 'Film Studio MCP Ready',
    detail: '2025-11-25 JSON-RPC 2.0, 16 tools, local-first automation',
    icon: Terminal,
    accentClass: 'text-teal-400 bg-teal-500/10 border-teal-500/20',
  },
  {
    title: '100% Local · Offline PWA',
    detail: 'Zero server upload, IndexedDB Recipes, History & Virtual Copies',
    icon: ShieldCheck,
    accentClass: 'text-[color:var(--ui-text-green-400)] bg-emerald-500/10 border-emerald-500/20',
  },
];

export const HomeScreen: React.FC = () => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isLoadingSample, setIsLoadingSample] = useState(false);

  const {
    image,
    activeFilmId,
    activePresetId,
    adjustments,
    setFilm,
    setImage,
    setView,
  } = useEditorStore();

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const first = files[0];
    if (isWorkspaceVideo(first.name)) {
      useWorkspaceStore.getState().openVideoFile(first);
      setView('editor');
      return;
    }
    try {
      const { image: decoded, rawSource } = await decodeEditorImage(first);
      setImage(decoded, rawSource);
    } catch (err) {
      alert(`Error loading image: ${err}`);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    handleFiles(e.dataTransfer.files);
  };

  const loadSample = async (samplePath: string, name: string, targetFilmId?: FilmId) => {
    try {
      setIsLoadingSample(true);
      const fullUrl = getAssetUrl(samplePath);
      const res = await fetch(fullUrl);
      const blob = await res.blob();
      const decoded = await decodeImageFile(blob, name);
      if (targetFilmId) {
        setFilm(targetFilmId);
      }
      setImage(decoded);
    } catch (err) {
      alert(`Error loading sample: ${err}`);
    } finally {
      setIsLoadingSample(false);
    }
  };

  const baseFilm = FILM_PROFILES[activeFilmId];
  const preset = getMargarinePreset(activePresetId);
  const currentFilm = preset
    ? { ...baseFilm, name: preset.name, style: 'MARGARINE', id: 'MARGARINE' }
    : baseFilm;

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={handleDrop}
      className={`flex-1 overflow-y-auto overflow-x-hidden px-4 sm:px-6 pt-5 pb-20 md:pb-14 bg-[var(--ui-bg-07090c)] text-[color:var(--ui-text-slate100)] select-none transition-colors ${
        isDragOver
          ? 'bg-[var(--ui-bg-0f1522)] ring-2 ring-inset ring-[color:var(--ui-border-ff824f)]'
          : ''
      }`}
    >
      <input
        type="file"
        ref={fileInputRef}
        data-testid="home-file-input"
        onChange={(e) => handleFiles(e.target.files)}
        accept={`image/jpeg,image/png,image/webp,${RAW_FILE_ACCEPT},${VIDEO_FILE_ACCEPT}`}
        className="hidden"
      />

      <div className="max-w-6xl w-full mx-auto space-y-5 min-w-0">
        {/* Active Session Resume Strip (visible when an image is loaded) */}
        {image && (
          <div className="p-3.5 sm:p-4 rounded-2xl bg-gradient-to-r from-[var(--ui-session-from)] via-[var(--ui-session-via)] to-[var(--ui-session-from)] border border-amber-500/50 shadow-xl">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="w-12 h-12 rounded-xl overflow-hidden bg-black/50 border border-[color:var(--ui-border-344055)] flex-shrink-0 flex items-center justify-center relative">
                  {image.previewCanvas ? (
                    <img
                      src={image.previewCanvas.toDataURL('image/jpeg', 0.8)}
                      alt={image.name}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <ImageIcon className="w-5 h-5 text-[color:var(--ui-text-slate500)]" />
                  )}
                  <span className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-emerald-500 rounded-full border-2 border-[color:var(--ui-border-121620)]" />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mb-0.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider text-[color:var(--ui-text-amber-400)] font-bold inline-flex items-center gap-1">
                      <Sparkles className="w-3 h-3" aria-hidden="true" /> Active Session
                    </span>
                    <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
                      • {image.originalWidth} × {image.originalHeight} px
                    </span>
                  </div>
                  <div className="text-sm font-bold text-[color:var(--ui-text-slate100)] truncate">
                    {image.name}
                  </div>
                  <div className="text-xs text-[color:var(--ui-text-slate300)] flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono">
                    <span>
                      Profile:{' '}
                      <strong className="text-[color:var(--ui-text-amber-300)] font-sans">
                        {currentFilm?.name}
                      </strong>
                    </span>
                    <span className="text-[color:var(--ui-text-slate500)]">|</span>
                    <span>Strength: {adjustments.filmStrength}%</span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setView('editor')}
                data-testid="continue-editing-btn"
                className="flex-shrink-0 inline-flex items-center justify-center gap-2 py-2.5 px-5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs uppercase tracking-wider shadow-md transition-all cursor-pointer"
              >
                <span>Continue Editing</span>
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {/* 1-Page Hero & Launchpad */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch min-w-0">
          {/* Left Hero + Primary Dropzone CTA */}
          <div className="lg:col-span-7 p-5 sm:p-6 rounded-2xl bg-[var(--ui-bg-11141b)] border border-[color:var(--ui-border-202735)] shadow-xl flex flex-col justify-between gap-5 min-w-0">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-mono tracking-wider text-[color:var(--ui-text-ff824f)] bg-[#8B6CE8]/10 border border-[color:var(--ui-border-ff824f)]/30 px-2.5 py-0.5 rounded-full font-semibold">
                  <svg
                    className="w-3.5 h-3.5"
                    viewBox="0 0 64 64"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                    aria-hidden="true"
                  >
                    <path
                      d="M15 20L35 10V43L15 53ZM29 24L49 14V47L29 57Z"
                      stroke="currentColor"
                      strokeWidth="5"
                      strokeLinejoin="round"
                    />
                  </svg>
                  HD2Lab
                </span>
                <span className="text-[11px] font-mono text-[color:var(--ui-text-slate400)] bg-[var(--ui-bg-171c26)] border border-[color:var(--ui-border-283141)] px-2.5 py-0.5 rounded-full">
                  100% Local WebGL2 · Zero Upload · MCP Ready
                </span>
              </div>

              <div className="space-y-1.5">
                <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[color:var(--ui-text-slate100)]">
                  Film Studio
                </h1>
                <p className="text-sm font-semibold text-[color:var(--ui-text-slate200)]">
                  The Northern Palette — Precision Photographic Color Development Engine
                </p>
                <p className="text-xs text-[color:var(--ui-text-slate400)] leading-relaxed max-w-2xl">
                  33³ 3D LUT film emulation, Pro Develop 3-way grading, AI Local Masks v2 &amp; Lens
                  Blur, Guided Upright, 27 RAW formats, and WebCodecs video grading — engineered to
                  run strictly inside browser memory.
                </p>
              </div>
            </div>

            {/* Primary CTA & Dropzone */}
            <div
              data-testid="home-dropzone"
              className={`rounded-xl border border-dashed p-3.5 sm:p-4 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                isDragOver
                  ? 'border-[color:var(--ui-border-ff824f)] bg-[var(--ui-bg-181f2c)]'
                  : 'border-[color:var(--ui-border-2f3b4e)] bg-[var(--ui-bg-0f1218)]'
              }`}
            >
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[color:var(--ui-text-slate200)]">
                  Drop photo, RAW, or video anywhere
                </div>
                <div className="text-[11px] font-mono text-[color:var(--ui-text-slate400)] mt-0.5">
                  JPG · PNG · WebP · 27 RAW · MP4/MOV/WebM
                </div>
              </div>

              <button
                type="button"
                data-testid="home-select-photo-btn"
                aria-label="Select Photo (JPG, PNG, WebP)"
                onClick={() => openPhotoChooser(() => fileInputRef.current?.click())}
                className="flex-shrink-0 inline-flex items-center justify-center gap-2 py-2.5 px-5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs tracking-wider uppercase transition-all shadow-md cursor-pointer"
              >
                <Upload className="w-4 h-4" aria-hidden="true" />
                <span>Select Photo</span>
              </button>
            </div>
          </div>

          {/* Right: Quick-Start Calibration Samples + Studio Guarantees */}
          <div className="lg:col-span-5 p-5 sm:p-6 rounded-2xl bg-[var(--ui-bg-11141b)] border border-[color:var(--ui-border-202735)] shadow-xl flex flex-col justify-between gap-4 min-w-0">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-[color:var(--ui-text-slate100)] inline-flex items-center gap-2">
                  <ImageIcon className="w-4 h-4 text-[color:var(--ui-text-blue-400)]" aria-hidden="true" />
                  <span>Calibration Samples</span>
                </h2>
                <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
                  Instant Launch
                </span>
              </div>
              <p className="text-xs text-[color:var(--ui-text-slate400)] leading-relaxed">
                Test film color transformations, skin tones, and dynamic range immediately with
                built-in photographic targets.
              </p>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={isLoadingSample}
                onClick={() =>
                  loadSample('samples/film_test_portrait.jpg', 'HD2Lab_Film_Portrait.jpg')
                }
                className="p-3 rounded-xl bg-[var(--ui-bg-171c26)] hover:bg-[var(--ui-bg-222a38)] text-[color:var(--ui-text-slate200)] border border-[color:var(--ui-border-283141)] hover:border-amber-500/40 text-xs font-semibold flex flex-col items-center text-center transition-all cursor-pointer disabled:opacity-60"
              >
                <span className="font-sans">Portrait</span>
                <span className="text-[10px] font-mono text-[color:var(--ui-text-amber-400)] mt-0.5">
                  35mm Film
                </span>
              </button>
              <button
                type="button"
                disabled={isLoadingSample}
                onClick={() => loadSample('samples/color_chart.png', 'HD2Lab_Color_Target.png')}
                className="p-3 rounded-xl bg-[var(--ui-bg-171c26)] hover:bg-[var(--ui-bg-222a38)] text-[color:var(--ui-text-slate200)] border border-[color:var(--ui-border-283141)] hover:border-amber-500/40 text-xs font-semibold flex flex-col items-center text-center transition-all cursor-pointer disabled:opacity-60"
              >
                <span className="font-sans">Color Target</span>
                <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)] mt-0.5">
                  24-Patch
                </span>
              </button>
              <button
                type="button"
                disabled={isLoadingSample}
                onClick={() =>
                  loadSample('samples/landscape_test.png', 'HD2Lab_Landscape_Gamut.png')
                }
                className="p-3 rounded-xl bg-[var(--ui-bg-171c26)] hover:bg-[var(--ui-bg-222a38)] text-[color:var(--ui-text-slate200)] border border-[color:var(--ui-border-283141)] hover:border-amber-500/40 text-xs font-semibold flex flex-col items-center text-center transition-all cursor-pointer disabled:opacity-60"
              >
                <span className="font-sans">Landscape</span>
                <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)] mt-0.5">
                  Gamut
                </span>
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 pt-2 border-t border-[color:var(--ui-border-1f2634)] text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
              <div className="flex items-center gap-1.5 min-w-0">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" aria-hidden="true" />
                <span className="truncate">Zero Upload</span>
              </div>
              <div className="flex items-center gap-1.5 min-w-0">
                <Cpu className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)] flex-shrink-0" aria-hidden="true" />
                <span className="truncate">WebGL2 LUT</span>
              </div>
              <div className="flex items-center gap-1.5 min-w-0">
                <CheckCircle2 className="w-3.5 h-3.5 text-sky-400 flex-shrink-0" aria-hidden="true" />
                <span className="truncate">Offline PWA</span>
              </div>
            </div>
          </div>
        </section>

        {/* 9 Film Profiles Compact Visual Strip (FS-001..FS-009) */}
        <section aria-label="Original Film Signatures" className="space-y-2.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold text-[color:var(--ui-text-slate100)] uppercase tracking-wider inline-flex items-center gap-2">
              <Layers className="w-3.5 h-3.5 text-[color:var(--ui-text-ff824f)]" aria-hidden="true" />
              <span>Original Film Signatures (9)</span>
            </h2>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[var(--ui-bg-171c26)] text-[color:var(--ui-text-slate400)] border border-[color:var(--ui-border-283141)]">
              FS-001 – FS-009 · 33³ 3D LUTs
            </span>
          </div>

          <div
            data-testid="home-film-strip"
            className="grid grid-cols-3 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-9 gap-2 min-w-0"
          >
            {FILM_LIST.map((profile) => {
              const thumbUrl = getAssetUrl(`thumbnails/${profile.id}.jpg`);
              const isCurrent = Boolean(image && activeFilmId === profile.id && !activePresetId);

              return (
                <button
                  type="button"
                  key={profile.id}
                  data-testid={`home-film-${profile.id}`}
                  onClick={() => {
                    if (image) {
                      setFilm(profile.id);
                      setView('editor');
                    } else {
                      loadSample(
                        'samples/film_test_portrait.jpg',
                        'HD2Lab_Film_Portrait.jpg',
                        profile.id,
                      );
                    }
                  }}
                  className={`p-2 rounded-xl border text-left transition-all cursor-pointer group min-w-0 flex flex-col gap-1.5 ${
                    isCurrent
                      ? 'bg-[var(--ui-bg-181f2c)] border-amber-500/70 shadow-md'
                      : 'bg-[var(--ui-bg-12151d)] border-[color:var(--ui-border-1f2634)] hover:bg-[var(--ui-bg-161c28)] hover:border-[color:var(--ui-border-2f394c)]'
                  }`}
                >
                  <div className="w-full aspect-[4/3] rounded-lg overflow-hidden bg-[var(--ui-bg-181d26)] border border-[color:var(--ui-border-273244)] relative flex items-center justify-center">
                    <span className="text-[9px] font-mono text-[color:var(--ui-text-slate500)] select-none">
                      {profile.id}
                    </span>
                    <img
                      src={thumbUrl}
                      alt={profile.name}
                      className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition-transform"
                      loading="lazy"
                      onError={(e) => {
                        (e.currentTarget as HTMLElement).style.display = 'none';
                      }}
                    />
                    <span className="absolute top-1 left-1 text-[8px] font-mono font-bold px-1 py-0.5 rounded bg-black/65 text-white/90 leading-none">
                      {profile.id}
                    </span>
                  </div>

                  <div className="min-w-0">
                    <div className="text-[11px] font-bold text-[color:var(--ui-text-slate100)] group-hover:text-[color:var(--ui-text-amber-300)] transition-colors truncate">
                      {profile.name}
                    </div>
                    <div className="text-[10px] text-[color:var(--ui-text-slate400)] truncate">
                      {profile.style}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Compact 1-Page Studio Capability Matrix */}
        <section aria-label="Film Studio Capabilities" className="space-y-2.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold text-[color:var(--ui-text-slate100)] uppercase tracking-wider">
              Studio Capabilities
            </h2>
            <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
              Browser-Native Darkroom Pipeline
            </span>
          </div>

          <div
            data-testid="home-feature-matrix"
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 min-w-0"
          >
            {CAPABILITY_MATRIX.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="p-3 rounded-xl bg-[var(--ui-bg-11141b)] border border-[color:var(--ui-border-1f2634)] flex items-start gap-2.5 min-w-0"
                >
                  <div
                    className={`w-7 h-7 rounded-lg border flex items-center justify-center flex-shrink-0 ${item.accentClass}`}
                  >
                    <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-xs font-semibold text-[color:var(--ui-text-slate100)] leading-snug">
                      {item.title}
                    </h3>
                    <p className="text-[11px] text-[color:var(--ui-text-slate400)] leading-snug mt-0.5">
                      {item.detail}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
};

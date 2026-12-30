import React, { useRef, useState } from 'react';
import {
  Aperture,
  ArrowRight,
  Crop,
  Film,
  Image as ImageIcon,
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

interface CapabilityPill {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const CAPABILITY_PILLS: CapabilityPill[] = [
  { label: 'Pro Develop', icon: Sliders },
  { label: '3-Way Grading', icon: Sparkles },
  { label: 'Crop & Upright', icon: Crop },
  { label: 'AI Masks', icon: Wand2 },
  { label: 'Lens Blur', icon: Aperture },
  { label: 'RAW · Video · MCP', icon: Terminal },
];

const SAMPLE_ITEMS = [
  {
    label: 'Portrait',
    tag: '35mm',
    path: 'samples/film_test_portrait.jpg',
    fileName: 'HD2Lab_Film_Portrait.jpg',
  },
  {
    label: 'Color Target',
    tag: '24-Patch',
    path: 'samples/color_chart.png',
    fileName: 'HD2Lab_Color_Target.png',
  },
  {
    label: 'Landscape',
    tag: 'Gamut',
    path: 'samples/landscape_test.png',
    fileName: 'HD2Lab_Landscape_Gamut.png',
  },
] as const;

export const HomeScreen: React.FC = () => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isLoadingSample, setIsLoadingSample] = useState(false);

  const {
    image,
    activeFilmId,
    activePresetId,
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
      className={`flex-1 overflow-y-auto overflow-x-hidden px-4 sm:px-6 py-6 sm:py-8 pb-20 md:pb-10 bg-[var(--ui-bg-07090c)] text-[color:var(--ui-text-slate100)] select-none transition-colors flex flex-col ${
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

      <div className="max-w-5xl w-full mx-auto my-auto space-y-5 min-w-0">
        {/* 1. Compact Top Bar */}
        <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            <span className="inline-flex items-center gap-1.5 text-[10px] font-mono tracking-wider uppercase text-[color:var(--ui-text-ff824f)] bg-[#8B6CE8]/10 border border-[color:var(--ui-border-ff824f)]/35 px-2 py-0.5 rounded-md font-semibold">
              <svg
                className="w-3 h-3"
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
            <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[color:var(--ui-text-slate100)]">
              Film Studio
            </h1>
          </div>

          <p className="text-xs font-mono text-[color:var(--ui-text-slate400)]">
            The Northern Palette · Local WebGL2 Darkroom · Zero Upload
          </p>
        </header>

        {/* 2. Central Interactive Dropzone + 3 Sample Chips */}
        <section
          data-testid="home-dropzone"
          className={`rounded-lg border p-4 sm:p-5 transition-colors flex flex-col lg:flex-row lg:items-center justify-between gap-4 min-w-0 ${
            isDragOver
              ? 'border-[color:var(--ui-border-ff824f)] bg-[var(--ui-bg-181f2c)]'
              : 'border-[color:var(--ui-border-202735)] bg-[var(--ui-bg-11141b)]'
          }`}
        >
          <div className="flex-1 min-w-0 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-[color:var(--ui-text-slate100)]">
                  Drop photo, RAW, or video
                </div>
                <div className="text-[11px] font-mono text-[color:var(--ui-text-slate400)] mt-0.5">
                  JPG · PNG · WebP · 27 RAW · MP4/MOV/WebM
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
                <button
                  type="button"
                  data-testid="home-select-photo-btn"
                  aria-label="Select Photo (JPG, PNG, WebP)"
                  onClick={() => openPhotoChooser(() => fileInputRef.current?.click())}
                  className="inline-flex items-center justify-center gap-2 py-2 px-4 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs tracking-wider uppercase transition-colors cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Select Photo</span>
                </button>

                {image && (
                  <button
                    type="button"
                    onClick={() => setView('editor')}
                    data-testid="continue-editing-btn"
                    className="inline-flex items-center justify-center gap-1.5 py-2 px-3.5 rounded-lg bg-[var(--ui-bg-171c26)] hover:bg-[var(--ui-bg-222a38)] text-[color:var(--ui-text-slate100)] border border-amber-500/50 font-semibold text-xs tracking-wide transition-colors cursor-pointer"
                  >
                    <span>Continue Editing</span>
                    <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            {image && (
              <div className="flex items-center gap-2.5 pt-2.5 border-t border-[color:var(--ui-border-1f2634)] min-w-0">
                <div className="w-7 h-7 rounded overflow-hidden bg-black/40 border border-[color:var(--ui-border-283141)] flex-shrink-0 flex items-center justify-center">
                  {image.previewCanvas ? (
                    <img
                      src={image.previewCanvas.toDataURL('image/jpeg', 0.75)}
                      alt={image.name}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <ImageIcon className="w-3.5 h-3.5 text-[color:var(--ui-text-slate500)]" />
                  )}
                </div>
                <span className="text-xs font-medium text-[color:var(--ui-text-slate200)] truncate">
                  {image.name}
                </span>
                <span className="text-[11px] font-mono text-[color:var(--ui-text-slate400)] flex-shrink-0">
                  {image.originalWidth}×{image.originalHeight} · {currentFilm?.name}
                </span>
              </div>
            )}
          </div>

          {/* 3 Compact Clickable Sample Photo Chips */}
          <div className="pt-3 border-t border-[color:var(--ui-border-1f2634)] lg:pt-0 lg:border-t-0 lg:border-l lg:pl-5 lg:w-64 flex-shrink-0 min-w-0">
            <div className="text-[10px] font-mono uppercase tracking-wider text-[color:var(--ui-text-slate400)] mb-2">
              Samples
            </div>
            <div className="flex flex-wrap lg:grid lg:grid-cols-1 gap-1.5 min-w-0">
              {SAMPLE_ITEMS.map((sample) => (
                <button
                  key={sample.label}
                  type="button"
                  disabled={isLoadingSample}
                  onClick={() => loadSample(sample.path, sample.fileName)}
                  className="inline-flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--ui-bg-171c26)] hover:bg-[var(--ui-bg-222a38)] text-[color:var(--ui-text-slate200)] border border-[color:var(--ui-border-283141)] hover:border-amber-500/50 text-xs font-medium transition-colors cursor-pointer disabled:opacity-60"
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <ImageIcon
                      className="w-3 h-3 text-[color:var(--ui-text-amber-400)] flex-shrink-0"
                      aria-hidden="true"
                    />
                    <span>{sample.label}</span>
                  </span>
                  <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
                    {sample.tag}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 3. 9 Film Profiles Strip (FS-001..FS-009) */}
        <section aria-label="Film Profiles" className="space-y-2 min-w-0">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <h2 className="text-[11px] font-mono font-semibold uppercase tracking-wider text-[color:var(--ui-text-slate300)] inline-flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5 text-[color:var(--ui-text-ff824f)]" aria-hidden="true" />
              <span>Film Profiles</span>
            </h2>
            <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
              FS-001 – FS-009 · 33³ LUT
            </span>
          </div>

          <div
            data-testid="home-film-strip"
            className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-9 gap-2 min-w-0"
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
                  className={`p-1.5 rounded-lg border text-left transition-colors cursor-pointer group min-w-0 flex flex-col gap-1 ${
                    isCurrent
                      ? 'bg-[var(--ui-bg-181f2c)] border-amber-500/70'
                      : 'bg-[var(--ui-bg-12151d)] border-[color:var(--ui-border-1f2634)] hover:bg-[var(--ui-bg-161c28)] hover:border-[color:var(--ui-border-2f394c)]'
                  }`}
                >
                  <div className="w-full aspect-[4/3] rounded overflow-hidden bg-[var(--ui-bg-181d26)] border border-[color:var(--ui-border-273244)] relative flex items-center justify-center">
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

                  <div className="min-w-0 px-0.5">
                    <div className="text-[11px] font-bold text-[color:var(--ui-text-slate100)] group-hover:text-[color:var(--ui-text-amber-300)] transition-colors truncate">
                      {profile.name}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* 4. 1-Line Capability Pills */}
        <section aria-label="Studio Capabilities" className="min-w-0">
          <div
            data-testid="home-feature-matrix"
            className="flex flex-wrap items-center gap-1.5 min-w-0"
          >
            {CAPABILITY_PILLS.map((pill) => {
              const Icon = pill.icon;
              return (
                <span
                  key={pill.label}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[var(--ui-bg-11141b)] border border-[color:var(--ui-border-1f2634)] text-[11px] font-mono text-[color:var(--ui-text-slate300)]"
                >
                  <Icon
                    className="w-3 h-3 text-[color:var(--ui-text-amber-400)] flex-shrink-0"
                    aria-hidden="true"
                  />
                  <span>{pill.label}</span>
                </span>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
};

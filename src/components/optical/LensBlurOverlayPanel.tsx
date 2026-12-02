import React, { useEffect } from 'react';
import { Aperture, X } from 'lucide-react';
import { useEditorStore } from '../../stores/editorStore';
import { isFeatureVisible } from '../../config/featureVisibility';
import { LensBlurPanel } from './LensBlurPanel';

export function LensBlurButton({ onOpen }: { onOpen?: () => void }) {
  const image = useEditorStore((state) => state.image);
  const isLensBlurOpen = useEditorStore((state) => state.isLensBlurOpen);
  const lensBlurEnabled = useEditorStore((state) => state.lensBlur.enabled);
  const toggleLensBlur = useEditorStore((state) => state.toggleLensBlur);

  if (!isFeatureVisible('subjectMatteLensBlur')) return null;

  return (
    <button
      type="button"
      data-testid="lens-blur-toggle"
      aria-label="Lens Blur & Subject Matte"
      title="Lens Blur & Subject Matte"
      aria-expanded={isLensBlurOpen}
      aria-controls="lens-blur-overlay-panel"
      disabled={!image}
      onClick={() => {
        toggleLensBlur();
        onOpen?.();
      }}
      className={`relative shrink-0 rounded-md border p-1.5 transition-colors disabled:opacity-40 ${
        isLensBlurOpen
          ? 'border-amber-500 bg-amber-500/15 text-[color:var(--ui-text-amber-300)]'
          : 'border-[color:var(--ui-border-303641)] text-[color:var(--ui-text-amber-400)] hover:bg-amber-500/10'
      }`}
    >
      <Aperture className="h-4 w-4" aria-hidden="true" />
      {lensBlurEnabled && !isLensBlurOpen && (
        <span
          aria-hidden="true"
          className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[var(--ui-accent)]"
        />
      )}
    </button>
  );
}

/**
 * Floating Lens Blur & Subject Matte overlay inside the photo workspace.
 *
 * Uses `absolute` positioning (`data-photo-overlay`) identically to Color Lab
 * and Camera Effects so opening or closing it never alters the PC viewport
 * dimensions, zoom, or pan. Auto-hides while brush painting is active so the
 * floating brush bar has an unobstructed view of the image.
 */
export const LensBlurOverlayPanel: React.FC = () => {
  const image = useEditorStore((state) => state.image);
  const isLensBlurOpen = useEditorStore((state) => state.isLensBlurOpen);
  const isLensBlurDepthEditing = useEditorStore((state) => state.isLensBlurDepthEditing);
  const lensBlur = useEditorStore((state) => state.lensBlur);
  const setLensBlur = useEditorStore((state) => state.setLensBlur);
  const setLensBlurOpen = useEditorStore((state) => state.setLensBlurOpen);

  useEffect(() => {
    if (!isLensBlurOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const state = useEditorStore.getState();
        if (state.isLensBlurDepthEditing) {
          state.setLensBlurDepthEditing(false);
        } else {
          state.setLensBlurOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isLensBlurOpen]);

  if (!image || !isFeatureVisible('subjectMatteLensBlur') || !isLensBlurOpen || isLensBlurDepthEditing) {
    return null;
  }

  return (
    <section
      id="lens-blur-overlay-panel"
      data-testid="lens-blur-overlay-panel"
      data-photo-overlay
      aria-label="Lens Blur and Subject Matte"
      className="absolute right-3 bottom-14 z-20 w-[min(320px,calc(100%-24px))] max-h-[calc(100%-68px)] overflow-y-auto overscroll-contain rounded-xl border border-[color:var(--ui-border-526079)] bg-[var(--ui-bg-121722)]/95 text-xs text-[color:var(--ui-text-slate200)] shadow-2xl backdrop-blur"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-[color:var(--ui-border-slate700)] bg-[var(--ui-bg-121722)] px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <Aperture className="h-3.5 w-3.5 text-[color:var(--ui-text-amber-400)]" aria-hidden="true" />
          <h3 className="font-semibold text-[color:var(--ui-text-amber-400)]">Lens Blur & Matte</h3>
        </div>
        <button
          type="button"
          aria-label="Close Lens Blur"
          data-testid="lens-blur-close"
          onClick={() => setLensBlurOpen(false)}
          className="rounded p-1 text-[color:var(--ui-text-slate300)] hover:text-[color:var(--ui-text-slate100)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="p-3">
        <LensBlurPanel
          state={lensBlur}
          onChange={(patch) => {
            setLensBlur(patch, false);
            if (patch.enabled === false) useEditorStore.getState().setLensBlurDepthEditing(false);
          }}
          onCommitStart={() => setLensBlur({}, false)}
          onCommitEnd={() => setLensBlur({}, true)}
        />
      </div>
    </section>
  );
};

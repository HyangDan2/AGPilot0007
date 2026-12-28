import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Film,
  Flag,
  Image as ImageIcon,
  RotateCcw,
  Search,
  Star,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useUIStore } from '../stores/uiStore';
import {
  type ColorLabel,
  DEFAULT_CULLING_META,
  type PhotoCullingMeta,
  type PhotoFlag,
  filterWorkspaceEntries,
  useCullingStore,
} from '../stores/cullingStore';
import { requestThumbnail } from '../engine/image/thumbnails';
import type { WorkspaceEntry } from '../engine/image/workspace';

const COLOR_LABELS: ColorLabel[] = ['none', 'red', 'yellow', 'green', 'blue', 'purple'];

const COLOR_LABEL_STYLES: Record<ColorLabel, { dot: string; label: string }> = {
  none: { dot: 'bg-transparent border border-[color:var(--ui-border-slate600)]', label: 'None' },
  red: { dot: 'bg-red-500', label: 'Red' },
  yellow: { dot: 'bg-amber-400', label: 'Yellow' },
  green: { dot: 'bg-emerald-500', label: 'Green' },
  blue: { dot: 'bg-sky-500', label: 'Blue' },
  purple: { dot: 'bg-violet-500', label: 'Purple' },
};

function nextColorLabel(current: ColorLabel): ColorLabel {
  const index = COLOR_LABELS.indexOf(current);
  return COLOR_LABELS[(index + 1) % COLOR_LABELS.length];
}

interface GridCardProps {
  entry: WorkspaceEntry;
  active: boolean;
  meta: PhotoCullingMeta;
  onSelect: (e: React.MouseEvent<HTMLDivElement>) => void;
  onOpenDevelop: () => void;
  onSetRating: (rating: number) => void;
  onSetFlag: (flag: PhotoFlag) => void;
  onSetColorLabel: (label: ColorLabel) => void;
}

function LibraryGridCard({
  entry,
  active,
  meta,
  onSelect,
  onOpenDevelop,
  onSetRating,
  onSetFlag,
  onSetColorLabel,
}: GridCardProps) {
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const isVideo = entry.kind === 'video';

  useEffect(() => {
    if (isVideo) {
      setThumbUrl(null);
      return;
    }
    const controller = new AbortController();
    setThumbUrl(null);
    requestThumbnail(entry, controller.signal).then((url) => {
      if (!controller.signal.aborted) {
        setThumbUrl(url);
      }
    });
    return () => controller.abort();
  }, [entry, isVideo]);

  const isRejected = meta.flag === 'reject';
  const isPicked = meta.flag === 'pick';
  const colorStyle = COLOR_LABEL_STYLES[meta.colorLabel];

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="library-grid-card"
      data-photo-id={entry.id}
      data-active={active ? 'true' : 'false'}
      data-flag={meta.flag}
      onClick={onSelect}
      onDoubleClick={onOpenDevelop}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onOpenDevelop();
        }
      }}
      className={`group flex flex-col overflow-hidden rounded-lg border transition-colors select-none cursor-pointer ${
        active
          ? 'border-amber-400 bg-amber-500/10 ring-2 ring-amber-400/60'
          : 'border-[color:var(--ui-border-slate700)] bg-[var(--ui-bg-111722)] hover:border-[color:var(--ui-border-slate600)]'
      } ${isRejected ? 'opacity-60' : ''}`}
    >
      {/* Thumbnail container */}
      <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-black">
        {isVideo ? (
          <Film className="h-8 w-8 text-[color:var(--ui-text-amber-400)]" />
        ) : thumbUrl ? (
          <img
            src={thumbUrl}
            alt={entry.name}
            draggable={false}
            className="h-full w-full object-contain"
          />
        ) : (
          <ImageIcon className="h-7 w-7 text-[color:var(--ui-text-slate600)]" />
        )}

        {/* Top-left flag badges */}
        <div
          className="absolute top-1.5 left-1.5 flex items-center gap-1"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            data-testid="card-flag-pick"
            aria-label={`Pick ${entry.name}`}
            aria-pressed={isPicked}
            title="Pick"
            onClick={() => onSetFlag(isPicked ? 'none' : 'pick')}
            className={`flex h-6 w-6 items-center justify-center rounded border text-[10px] transition-colors ${
              isPicked
                ? 'border-emerald-400 bg-emerald-600/90 text-white'
                : 'border-white/15 bg-black/60 text-slate-300 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-black/80'
            }`}
          >
            <Check className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="card-flag-reject"
            aria-label={`Reject ${entry.name}`}
            aria-pressed={isRejected}
            title="Reject"
            onClick={() => onSetFlag(isRejected ? 'none' : 'reject')}
            className={`flex h-6 w-6 items-center justify-center rounded border text-[10px] transition-colors ${
              isRejected
                ? 'border-red-400 bg-red-600/90 text-white'
                : 'border-white/15 bg-black/60 text-slate-300 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-black/80'
            }`}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Top-right color label dot */}
        <button
          type="button"
          data-testid="card-color-label"
          aria-label={`Color label for ${entry.name}: ${colorStyle.label}`}
          title={`Color label: ${colorStyle.label} (click to cycle)`}
          onClick={(e) => {
            e.stopPropagation();
            onSetColorLabel(nextColorLabel(meta.colorLabel));
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          className="absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/60 hover:bg-black/80"
        >
          <span className={`h-3 w-3 rounded-full ${colorStyle.dot}`} />
        </button>
      </div>

      {/* Footer metadata & rating */}
      <div className="flex flex-col gap-1.5 p-2">
        <div className="flex items-center justify-between gap-1">
          <span
            title={entry.path}
            className="truncate text-xs font-medium text-[color:var(--ui-text-slate200)]"
          >
            {entry.name}
          </span>
          {meta.colorLabel !== 'none' && (
            <span
              className={`h-2.5 w-2.5 shrink-0 rounded-full ${colorStyle.dot}`}
              aria-hidden="true"
            />
          )}
        </div>

        {/* Star rating buttons (1..5) */}
        <div
          className="flex items-center gap-0.5"
          role="group"
          aria-label={`Star rating for ${entry.name}`}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {[1, 2, 3, 4, 5].map((star) => {
            const filled = star <= meta.rating;
            return (
              <button
                key={star}
                type="button"
                data-testid={`card-star-${star}`}
                aria-label={`Rate ${entry.name} ${star} star${star > 1 ? 's' : ''}`}
                aria-pressed={filled}
                onClick={() => onSetRating(meta.rating === star ? 0 : star)}
                className="rounded p-0.5 text-[color:var(--ui-text-slate500)] hover:text-amber-400 focus:outline-none focus:ring-1 focus:ring-amber-400"
              >
                <Star
                  className={`h-3.5 w-3.5 ${
                    filled ? 'fill-amber-400 text-amber-400' : 'text-[color:var(--ui-text-slate500)]'
                  }`}
                />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function LibraryGridView() {
  const entries = useWorkspaceStore((s) => s.entries);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const clickThumbnail = useWorkspaceStore((s) => s.clickThumbnail);
  const name = useWorkspaceStore((s) => s.name);

  const viewMode = useUIStore((s) => s.viewMode);
  const setViewMode = useUIStore((s) => s.setViewMode);

  const metaByPhoto = useCullingStore((s) => s.metaByPhoto);
  const filter = useCullingStore((s) => s.filter);
  const setRating = useCullingStore((s) => s.setRating);
  const setFlag = useCullingStore((s) => s.setFlag);
  const setColorLabel = useCullingStore((s) => s.setColorLabel);
  const setFilter = useCullingStore((s) => s.setFilter);
  const resetFilter = useCullingStore((s) => s.resetFilter);

  const filteredEntries = useMemo(
    () => filterWorkspaceEntries(entries, metaByPhoto, filter),
    [entries, metaByPhoto, filter]
  );

  if (viewMode !== 'grid') {
    return null;
  }

  const hasActiveFilter =
    filter.minRating > 0 ||
    filter.flag !== 'all' ||
    filter.colorLabel !== 'all' ||
    filter.query.trim().length > 0;

  return (
    <section
      data-testid="library-grid-view"
      aria-label="Library grid view"
      className="flex h-full min-h-0 flex-1 flex-col bg-[var(--ui-bg-0d1119)] text-[color:var(--ui-text-slate200)]"
    >
      {/* Top filter bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[color:var(--ui-border-slate700)] bg-[var(--ui-bg-111722)] px-4 py-2.5 text-xs">
        <div className="flex items-center gap-2 mr-auto">
          <button
            type="button"
            data-testid="library-back-to-develop"
            onClick={() => setViewMode('develop')}
            className="flex items-center gap-1.5 rounded-md border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-0d1119)] px-2.5 py-1.5 font-medium text-[color:var(--ui-text-slate200)] hover:border-amber-400 hover:text-amber-300"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to Develop (D)</span>
          </button>
          {name && (
            <span className="hidden sm:inline truncate max-w-[180px] text-[color:var(--ui-text-slate400)]">
              {name}
            </span>
          )}
          <span
            data-testid="library-grid-count"
            className="text-[color:var(--ui-text-slate400)]"
          >
            {filteredEntries.length} / {entries.length}
          </span>
        </div>

        {/* Search input */}
        <label className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[color:var(--ui-text-slate400)]" />
          <input
            type="search"
            data-testid="library-filter-search"
            aria-label="Search filename"
            placeholder="Search filename..."
            value={filter.query}
            onChange={(e) => setFilter({ query: e.target.value })}
            className="w-40 sm:w-48 rounded-md border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-0d1119)] py-1 pl-7 pr-2 text-xs text-[color:var(--ui-text-slate200)] placeholder:text-[color:var(--ui-text-slate500)] focus:border-amber-400 focus:outline-none"
          />
        </label>

        {/* Min star filter 0-5 */}
        <div
          className="flex items-center gap-1 rounded-md border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-0d1119)] px-2 py-1"
          role="group"
          aria-label="Minimum star rating filter"
        >
          <span className="text-[10px] uppercase tracking-wide text-[color:var(--ui-text-slate400)] mr-0.5">
            Min
          </span>
          <button
            type="button"
            data-testid="library-filter-star-0"
            aria-label="Any star rating"
            aria-pressed={filter.minRating === 0}
            onClick={() => setFilter({ minRating: 0 })}
            className={`rounded px-1.5 py-0.5 text-[11px] ${
              filter.minRating === 0
                ? 'bg-amber-500/20 text-amber-300 font-medium'
                : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
            }`}
          >
            All
          </button>
          {[1, 2, 3, 4, 5].map((star) => (
            <button
              key={star}
              type="button"
              data-testid={`library-filter-star-${star}`}
              aria-label={`Minimum ${star} star${star > 1 ? 's' : ''}`}
              aria-pressed={filter.minRating === star}
              onClick={() => setFilter({ minRating: filter.minRating === star ? 0 : star })}
              className="p-0.5"
            >
              <Star
                className={`h-3.5 w-3.5 ${
                  star <= filter.minRating
                    ? 'fill-amber-400 text-amber-400'
                    : 'text-[color:var(--ui-text-slate500)] hover:text-amber-300'
                }`}
              />
            </button>
          ))}
        </div>

        {/* Flag filter: All / Pick / Reject */}
        <div
          className="flex items-center gap-0.5 rounded-md border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-0d1119)] p-0.5"
          role="group"
          aria-label="Flag filter"
        >
          <Flag className="mx-1.5 h-3 w-3 text-[color:var(--ui-text-slate400)]" />
          {(
            [
              { value: 'all', label: 'All' },
              { value: 'pick', label: 'Pick' },
              { value: 'reject', label: 'Reject' },
            ] as const
          ).map((option) => (
            <button
              key={option.value}
              type="button"
              data-testid={`library-filter-flag-${option.value}`}
              aria-pressed={filter.flag === option.value}
              onClick={() => setFilter({ flag: option.value })}
              className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
                filter.flag === option.value
                  ? 'bg-amber-500/20 text-amber-300 font-medium'
                  : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>

        {/* Color label filter */}
        <div
          className="flex items-center gap-1 rounded-md border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-0d1119)] px-2 py-1"
          role="group"
          aria-label="Color label filter"
        >
          <button
            type="button"
            data-testid="library-filter-color-all"
            aria-pressed={filter.colorLabel === 'all'}
            onClick={() => setFilter({ colorLabel: 'all' })}
            className={`rounded px-1.5 py-0.5 text-[11px] ${
              filter.colorLabel === 'all'
                ? 'bg-amber-500/20 text-amber-300 font-medium'
                : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
            }`}
          >
            All
          </button>
          {(['red', 'yellow', 'green', 'blue', 'purple'] as const).map((color) => (
            <button
              key={color}
              type="button"
              data-testid={`library-filter-color-${color}`}
              aria-label={`Filter by ${COLOR_LABEL_STYLES[color].label} label`}
              aria-pressed={filter.colorLabel === color}
              onClick={() =>
                setFilter({ colorLabel: filter.colorLabel === color ? 'all' : color })
              }
              className={`flex h-5 w-5 items-center justify-center rounded-full ${
                filter.colorLabel === color ? 'ring-2 ring-amber-400' : 'opacity-75 hover:opacity-100'
              }`}
            >
              <span className={`h-3 w-3 rounded-full ${COLOR_LABEL_STYLES[color].dot}`} />
            </button>
          ))}
        </div>

        {/* Reset Filter button */}
        <button
          type="button"
          data-testid="library-filter-reset"
          disabled={!hasActiveFilter}
          onClick={resetFilter}
          className="flex items-center gap-1 rounded-md border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-0d1119)] px-2.5 py-1.5 text-[11px] text-[color:var(--ui-text-slate300)] hover:border-amber-400 hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Reset Filter</span>
        </button>
      </div>

      {/* Responsive CSS Grid */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {entries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-[color:var(--ui-text-slate400)]">
            <ImageIcon className="h-10 w-10 text-[color:var(--ui-text-slate600)]" />
            <p>No workspace photos loaded.</p>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-sm text-[color:var(--ui-text-slate400)]">
            <p>No photos match the current culling filter.</p>
            <button
              type="button"
              onClick={resetFilter}
              className="rounded-md border border-[color:var(--ui-border-slate600)] px-3 py-1.5 text-xs text-[color:var(--ui-text-slate200)] hover:border-amber-400"
            >
              Reset Filter
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {filteredEntries.map((entry) => {
              const meta = metaByPhoto[entry.id] ?? DEFAULT_CULLING_META;
              return (
                <LibraryGridCard
                  key={entry.id}
                  entry={entry}
                  active={entry.id === activeId}
                  meta={meta}
                  onSelect={(e) =>
                    clickThumbnail(entry.id, {
                      shiftKey: e.shiftKey,
                      toggle: e.metaKey || e.ctrlKey,
                    })
                  }
                  onOpenDevelop={() => {
                    clickThumbnail(entry.id);
                    setViewMode('develop');
                  }}
                  onSetRating={(rating) => setRating(entry.id, rating)}
                  onSetFlag={(flag) => setFlag(entry.id, flag)}
                  onSetColorLabel={(label) => setColorLabel(entry.id, label)}
                />
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

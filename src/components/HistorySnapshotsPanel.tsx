import React, { useState } from 'react';
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  History,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useEditorStore } from '../stores/editorStore';
import {
  MAX_SNAPSHOTS_PER_PHOTO,
  describeHistoryEntry,
  jumpToHistoryIndex,
  useSnapshotStore,
} from '../stores/snapshotStore';

export interface HistorySnapshotsPanelProps {
  defaultOpen?: boolean;
}

type ActiveTab = 'history' | 'snapshots';

function formatSnapshotTime(timestamp: number): string {
  try {
    const date = new Date(timestamp);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export const HistorySnapshotsPanel: React.FC<HistorySnapshotsPanelProps> = ({
  defaultOpen = true,
}) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [activeTab, setActiveTab] = useState<ActiveTab>('history');
  const [snapshotName, setSnapshotName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  const image = useEditorStore((s) => s.image);
  const history = useEditorStore((s) => s.history);
  const historyIndex = useEditorStore((s) => s.historyIndex);
  const guidedUprightSession = useEditorStore((s) => s.guidedUprightSession);
  const maskLayerSession = useEditorStore((s) => s.maskLayerSession);

  const byPhoto = useSnapshotStore((s) => s.byPhoto);
  const createSnapshot = useSnapshotStore((s) => s.createSnapshot);
  const applySnapshot = useSnapshotStore((s) => s.applySnapshot);
  const renameSnapshot = useSnapshotStore((s) => s.renameSnapshot);
  const deleteSnapshot = useSnapshotStore((s) => s.deleteSnapshot);

  const photoKey = image ? image.workspaceKey || image.name : null;
  const snapshots = photoKey ? byPhoto[photoKey] ?? [] : [];
  const sessionLocked = Boolean(guidedUprightSession || maskLayerSession);

  const handleCreateSnapshot = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!photoKey) return;
    createSnapshot(photoKey, snapshotName);
    setSnapshotName('');
  };

  const startRename = (id: string, currentName: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(id);
    setEditingName(currentName);
  };

  const commitRename = (e?: React.FormEvent | React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (photoKey && editingId && editingName.trim()) {
      renameSnapshot(photoKey, editingId, editingName);
    }
    setEditingId(null);
    setEditingName('');
  };

  const cancelRename = (e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(null);
    setEditingName('');
  };

  return (
    <section
      data-testid="history-snapshots-panel"
      className="border-t border-[color:var(--ui-border-1c222c)] bg-[var(--ui-bg-0d0f14)] flex-shrink-0 select-none"
    >
      {/* Collapsible Header */}
      <button
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        aria-expanded={isOpen}
        className="w-full px-3.5 py-2 flex items-center justify-between text-left hover:bg-[var(--ui-bg-12161e)] transition-colors cursor-pointer"
      >
        <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[color:var(--ui-text-slate200)]">
          {isOpen ? (
            <ChevronDown className="w-3.5 h-3.5 text-[color:var(--ui-text-slate400)]" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-[color:var(--ui-text-slate400)]" />
          )}
          History &amp; Snapshots
        </span>
        <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
          {activeTab === 'history'
            ? `${historyIndex + 1}/${history.length}`
            : `${snapshots.length}/${MAX_SNAPSHOTS_PER_PHOTO}`}
        </span>
      </button>

      {isOpen && (
        <div className="border-t border-[color:var(--ui-border-1c222c)] bg-[var(--ui-bg-12161e)]/60">
          {/* Compact Tab Switcher */}
          <div
            role="tablist"
            aria-label="History and Snapshots"
            className="grid grid-cols-2 gap-1 p-1.5 bg-[var(--ui-bg-12161e)] border-b border-[color:var(--ui-border-1c222c)]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'history'}
              data-testid="tab-history"
              onClick={() => setActiveTab('history')}
              className={`flex items-center justify-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                activeTab === 'history'
                  ? 'bg-[var(--ui-bg-181e28)] text-[color:var(--ui-text-amber-300)] border border-amber-500/40'
                  : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)] border border-transparent'
              }`}
            >
              <History className="w-3 h-3" />
              History
              <span className="text-[9px] font-mono opacity-75">({history.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'snapshots'}
              data-testid="tab-snapshots"
              onClick={() => setActiveTab('snapshots')}
              className={`flex items-center justify-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                activeTab === 'snapshots'
                  ? 'bg-[var(--ui-bg-181e28)] text-[color:var(--ui-text-amber-300)] border border-amber-500/40'
                  : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)] border border-transparent'
              }`}
            >
              <Bookmark className="w-3 h-3" />
              Snapshots
              <span className="text-[9px] font-mono opacity-75">({snapshots.length})</span>
            </button>
          </div>

          {/* History Tab */}
          {activeTab === 'history' && (
            <div className="max-h-44 p-1.5 space-y-0.5" style={{ overflowY: 'auto' }}>
              {history.map((entry, idx) => {
                const label = describeHistoryEntry(entry, idx > 0 ? history[idx - 1] : undefined);
                const isCurrent = idx === historyIndex;
                const isFuture = idx > historyIndex;

                return (
                  <button
                    key={idx}
                    type="button"
                    disabled={sessionLocked}
                    onClick={() => jumpToHistoryIndex(idx)}
                    aria-current={isCurrent ? 'step' : undefined}
                    className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-md text-left text-[11px] transition-colors ${
                      sessionLocked ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
                    } ${
                      isCurrent
                        ? 'bg-[var(--ui-bg-181e28)] text-[color:var(--ui-text-amber-300)] border border-amber-500/50 font-semibold'
                        : isFuture
                          ? 'text-[color:var(--ui-text-slate500)] hover:bg-[var(--ui-bg-161c28)] hover:text-[color:var(--ui-text-slate300)] border border-transparent'
                          : 'text-[color:var(--ui-text-slate300)] hover:bg-[var(--ui-bg-161c28)] hover:text-[color:var(--ui-text-slate100)] border border-transparent'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0 truncate">
                      <span
                        className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                          isCurrent
                            ? 'bg-amber-400'
                            : isFuture
                              ? 'bg-[color:var(--ui-border-2e374a)]'
                              : 'bg-[color:var(--ui-text-slate500)]'
                        }`}
                      />
                      <span className="truncate">{label}</span>
                    </span>
                    <span className="text-[9px] font-mono text-[color:var(--ui-text-slate500)] flex-shrink-0">
                      #{idx + 1}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Snapshots Tab */}
          {activeTab === 'snapshots' && (
            <div className="p-2 space-y-2">
              <form onSubmit={handleCreateSnapshot} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={snapshotName}
                  onChange={(e) => setSnapshotName(e.target.value)}
                  placeholder="Snapshot name (optional)"
                  aria-label="Snapshot name"
                  disabled={!photoKey}
                  className="flex-1 min-w-0 px-2 py-1 rounded-md text-[11px] bg-[var(--ui-bg-121620)] border border-[color:var(--ui-border-222836)] text-[color:var(--ui-text-slate100)] placeholder:text-[color:var(--ui-text-slate500)] focus:outline-none focus:border-amber-500/60 disabled:opacity-50"
                />
                <button
                  type="submit"
                  data-testid="create-snapshot-btn"
                  disabled={!photoKey}
                  className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-amber-500/15 text-[color:var(--ui-text-amber-300)] border border-amber-500/40 hover:bg-amber-500/25 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed flex-shrink-0"
                >
                  <Plus className="w-3 h-3" />
                  Snapshot
                </button>
              </form>

              <div className="max-h-36 space-y-1" style={{ overflowY: 'auto' }}>
                {!photoKey ? (
                  <p className="text-[10px] text-[color:var(--ui-text-slate500)] text-center py-3">
                    Open a photo to save edit snapshots.
                  </p>
                ) : snapshots.length === 0 ? (
                  <p className="text-[10px] text-[color:var(--ui-text-slate500)] text-center py-3">
                    No snapshots yet. Save a look to revisit anytime.
                  </p>
                ) : (
                  snapshots.map((snap) => {
                    const isEditing = editingId === snap.id;
                    return (
                      <div
                        key={snap.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (!isEditing && !sessionLocked) {
                            applySnapshot(photoKey, snap.id);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (!isEditing && !sessionLocked && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            applySnapshot(photoKey, snap.id);
                          }
                        }}
                        className={`group flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-md bg-[var(--ui-bg-121620)]/80 border border-[color:var(--ui-border-222836)] hover:bg-[var(--ui-bg-161c28)] hover:border-[color:var(--ui-border-2e374a)] transition-colors ${
                          sessionLocked ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
                        }`}
                      >
                        {isEditing ? (
                          <div
                            className="flex items-center gap-1 flex-1 min-w-0"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="text"
                              value={editingName}
                              onChange={(e) => setEditingName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitRename();
                                if (e.key === 'Escape') {
                                  setEditingId(null);
                                  setEditingName('');
                                }
                              }}
                              aria-label="Rename snapshot"
                              autoFocus
                              className="flex-1 min-w-0 px-1.5 py-0.5 rounded text-[11px] bg-[var(--ui-bg-0d0f14)] border border-amber-500/50 text-[color:var(--ui-text-slate100)] focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={commitRename}
                              aria-label="Save snapshot name"
                              className="p-0.5 text-[color:var(--ui-text-amber-400)] hover:text-[color:var(--ui-text-amber-300)] cursor-pointer"
                            >
                              <Check className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={cancelRename}
                              aria-label="Cancel rename"
                              className="p-0.5 text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)] cursor-pointer"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="min-w-0 flex-1">
                              <div className="text-[11px] font-medium text-[color:var(--ui-text-slate200)] truncate">
                                {snap.name}
                              </div>
                              <div className="text-[9px] font-mono text-[color:var(--ui-text-slate500)] truncate">
                                {snap.state.activeFilmId} · {formatSnapshotTime(snap.createdAt)}
                              </div>
                            </div>
                            <div className="flex items-center gap-0.5 flex-shrink-0">
                              <button
                                type="button"
                                onClick={(e) => startRename(snap.id, snap.name, e)}
                                aria-label={`Rename ${snap.name}`}
                                className="p-1 rounded text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate100)] hover:bg-[var(--ui-bg-1e2636)] transition-colors cursor-pointer"
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                data-testid="delete-snapshot-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  deleteSnapshot(photoKey, snap.id);
                                }}
                                aria-label={`Delete ${snap.name}`}
                                className="p-1 rounded text-[color:var(--ui-text-slate400)] hover:text-red-400 hover:bg-[var(--ui-bg-1e2636)] transition-colors cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

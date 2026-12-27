import React, { useEffect, useRef } from 'react';
import { Keyboard, X } from 'lucide-react';
import { useUIStore } from '../stores/uiStore';
import { STUDIO_SHORTCUTS, type ShortcutCategory } from '../utils/shortcuts';

const CATEGORY_ORDER: readonly ShortcutCategory[] = [
  'Navigation',
  'View',
  'Tools',
  'Edit',
];

export const ShortcutsModal: React.FC = () => {
  const shortcutsOpen = useUIStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useUIStore((s) => s.setShortcutsOpen);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!shortcutsOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setShortcutsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, [shortcutsOpen, setShortcutsOpen]);

  if (!shortcutsOpen) return null;

  return (
    <div
      data-testid="shortcuts-modal"
      className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) setShortcutsOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-modal-title"
        className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-xl border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-111722)] text-[color:var(--ui-text-slate200)] shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between border-b border-[color:var(--ui-border-slate700)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Keyboard className="h-5 w-5 text-[color:var(--ui-text-amber-400)]" aria-hidden="true" />
            <h2 id="shortcuts-modal-title" className="text-sm font-semibold tracking-wide">
              Keyboard Shortcuts
            </h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            aria-label="Close keyboard shortcuts"
            onClick={() => setShortcutsOpen(false)}
            className="rounded-md p-1 text-[color:var(--ui-text-slate400)] hover:bg-[var(--ui-bg-slate800)] hover:text-[color:var(--ui-text-slate200)] focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 overflow-y-auto p-5">
          {CATEGORY_ORDER.map((category) => {
            const items = STUDIO_SHORTCUTS.filter((s) => s.category === category);
            if (items.length === 0) return null;
            return (
              <section key={category} aria-label={category} className="space-y-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[color:var(--ui-text-slate400)]">
                  {category}
                </h3>
                <ul className="divide-y divide-[color:var(--ui-border-slate700)]/60 rounded-lg border border-[color:var(--ui-border-slate700)] bg-[var(--ui-bg-0d1119)]/60">
                  {items.map((item) => (
                    <li
                      key={item.key}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                    >
                      <span className="text-[color:var(--ui-text-slate300)]">
                        {item.description}
                      </span>
                      <kbd className="shrink-0 rounded border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-111722)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[color:var(--ui-text-slate200)] shadow-xs">
                        {item.label}
                      </kbd>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>

        <div className="flex items-center justify-between border-t border-[color:var(--ui-border-slate700)] px-5 py-2.5 text-[11px] text-[color:var(--ui-text-slate400)]">
          <span>Shortcuts are paused while typing in inputs.</span>
          <span>
            Press{' '}
            <kbd className="rounded border border-[color:var(--ui-border-slate600)] bg-[var(--ui-bg-0d1119)] px-1.5 py-0.5 font-mono text-[10px]">
              Esc
            </kbd>{' '}
            to close
          </span>
        </div>
      </div>
    </div>
  );
};

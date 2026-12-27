import { useEffect, useId, useMemo, useRef, useState } from "react";

/** One runnable palette entry. `keywords` widen the match without being shown. */
export type PaletteCommand = {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
};

/**
 * Case-insensitive substring filter over label/hint/keywords.
 * Empty query keeps the original order so callers control prioritisation.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper lives beside its palette
export function filterPaletteCommands(commands: PaletteCommand[], query: string): PaletteCommand[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return commands;
  return commands.filter((command) => {
    const haystack = `${command.label} ${command.hint ?? ""} ${command.keywords ?? ""}`.toLowerCase();
    return haystack.includes(needle);
  });
}

/**
 * IME candidate-selection Enter/Escape must never execute or close the palette.
 * `keyCode === 229` covers browsers that only expose the legacy composition flag.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper unit-tested beside its palette
export function isComposingKeyboardEvent(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
): boolean {
  return event.isComposing || event.keyCode === 229;
}

/**
 * Ctrl+K command palette: a keyboard-first launcher for views and dashboard
 * actions. Arrow keys move, Enter runs, Escape closes; clicking the backdrop
 * also closes. The dialog traps Tab, restores focus to its opener on unmount,
 * and exposes combobox/listbox/option semantics for assistive technology.
 */
export function CommandPalette({
  open,
  commands,
  onClose,
}: {
  open: boolean;
  commands: PaletteCommand[];
  onClose: () => void;
}) {
  if (!open) return null;
  return <PaletteDialog commands={commands} onClose={onClose} />;
}

function PaletteDialog({ commands, onClose }: { commands: PaletteCommand[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const filtered = useMemo(() => filterPaletteCommands(commands, query), [commands, query]);
  const safeIndex = Math.min(activeIndex, Math.max(filtered.length - 1, 0));

  // Focus the search field once the dialog is in the DOM and hand focus back to
  // whatever opened the palette when it unmounts (external DOM sync).
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  // Keep the active option visible when the list scrolls.
  useEffect(() => {
    optionRefs.current[safeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [safeIndex, filtered.length]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposingKeyboardEvent(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "Tab") {
        const root = dialogRef.current;
        if (!root) return;
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [href], [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((element) => element.tabIndex >= 0);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!focusables.includes(active as HTMLElement)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex(Math.min(safeIndex + 1, Math.max(filtered.length - 1, 0)));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex(Math.max(safeIndex - 1, 0));
        return;
      }
      if (event.key === "Enter") {
        const command = filtered[safeIndex];
        if (!command) return;
        event.preventDefault();
        command.run();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filtered, safeIndex, onClose]);

  return (
    <div className="terminal-palette-backdrop" role="presentation" onClick={onClose}>
      <div
        ref={dialogRef}
        className="terminal-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(event) => event.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="terminal-palette-input"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          placeholder="命令 / 视图 / 操作…"
          aria-label="Command palette search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={filtered.length > 0}
          aria-controls={filtered.length > 0 ? listboxId : undefined}
          aria-activedescendant={filtered.length > 0 ? optionId(safeIndex) : undefined}
          autoComplete="off"
        />
        {filtered.length === 0 ? (
          <div className="terminal-palette-empty">无匹配命令</div>
        ) : (
          <ul id={listboxId} className="terminal-palette-list" role="listbox" aria-label="Commands">
            {filtered.map((command, index) => (
              <li key={command.id} role="presentation">
                <button
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  id={optionId(index)}
                  type="button"
                  role="option"
                  aria-selected={index === safeIndex}
                  tabIndex={-1}
                  className={`terminal-palette-item${index === safeIndex ? " is-active" : ""}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => {
                    command.run();
                    onClose();
                  }}
                >
                  <span>{command.label}</span>
                  {command.hint ? <small>{command.hint}</small> : null}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="terminal-palette-foot">↑↓ 选择 · ⏎ 执行 · Esc 关闭</div>
      </div>
    </div>
  );
}

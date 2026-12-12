import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface DocsContextMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  dividerBefore?: boolean;
  onSelect: () => void;
}

interface DocsContextMenuProps {
  x: number;
  y: number;
  items: DocsContextMenuItem[];
  onClose: () => void;
}

export function DocsContextMenu({
  x,
  y,
  items,
  onClose,
}: DocsContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const selectedActionRef = useRef(false);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    setPos({
      left: Math.min(Math.max(8, x), maxLeft),
      top: Math.min(Math.max(8, y), maxTop),
    });
  }, [x, y]);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const menuEl = menuRef.current;
    const firstBtn = menuEl?.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not([disabled])',
    );
    firstBtn?.focus();

    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const buttons = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>(
            'button[role="menuitem"]:not([disabled])',
          ) ?? [],
        );
        if (buttons.length === 0) return;
        e.preventDefault();
        const curIdx = buttons.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx = (curIdx + delta + buttons.length) % buttons.length;
        buttons[nextIdx]?.focus();
      }
    };
    const onWindowBlur = () => onClose();

    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
      const activeEl = document.activeElement;
      if (
        !selectedActionRef.current &&
        previouslyFocused &&
        previouslyFocused.isConnected &&
        typeof previouslyFocused.focus === "function" &&
        (!activeEl ||
          activeEl === document.body ||
          (menuEl !== null && menuEl.contains(activeEl)))
      ) {
        previouslyFocused.focus();
      }
    };
  }, [onClose]);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Document context menu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      className="fixed z-50 min-w-[200px] rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] py-1 shadow-xl"
    >
      {items.map((item) => (
        <div key={item.id}>
          {item.dividerBefore && (
            <div
              role="separator"
              className="my-1 border-t border-[var(--border-hairline)]"
            />
          )}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              selectedActionRef.current = true;
              onClose();
              item.onSelect();
            }}
            className="flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span>{item.label}</span>
            {item.shortcut && (
              <span className="mono-num text-[10px] text-[var(--text-muted)]">
                {item.shortcut}
              </span>
            )}
          </button>
        </div>
      ))}
    </div>
  );
}

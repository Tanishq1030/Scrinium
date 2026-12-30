import { useCallback, useEffect, useRef, useState } from "react";
import { scriniumIpc, type TerminalShell } from "../lib/ipc";
import { TerminalPane } from "./TerminalPane";

interface TerminalDrawerProps {
  onClose: () => void;
}

interface TerminalTab {
  id: string;
  shellId: string;
  title: string;
}

const TERMINAL_HEIGHT_KEY = "scrinium.terminalHeight";
const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 140;
const MAX_MARGIN = 120;

function fallbackShells(): TerminalShell[] {
  const isWindows = /Windows/i.test(navigator.userAgent);
  if (isWindows) {
    return [
      { id: "powershell.exe", label: "PowerShell", isDefault: true },
      { id: "cmd.exe", label: "Command Prompt", isDefault: false },
    ];
  }
  return [
    { id: "bash", label: "bash", isDefault: true },
    { id: "sh", label: "sh", isDefault: false },
  ];
}

function readStoredHeight(): number {
  try {
    const raw = window.localStorage.getItem(TERMINAL_HEIGHT_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= MIN_HEIGHT && parsed <= 720) {
      return parsed;
    }
  } catch {
    // Ignore unavailable storage and fall back to the default height.
  }
  return DEFAULT_HEIGHT;
}

function clampHeight(value: number): number {
  const max = Math.max(MIN_HEIGHT, window.innerHeight - MAX_MARGIN);
  return Math.min(max, Math.max(MIN_HEIGHT, value));
}

export function TerminalDrawer({ onClose }: TerminalDrawerProps) {
  const [shells, setShells] = useState<TerminalShell[]>([]);
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [newShellId, setNewShellId] = useState("");
  const [height, setHeight] = useState(readStoredHeight);

  const shellsRef = useRef<TerminalShell[]>([]);
  const shellTabCountsRef = useRef<Record<string, number>>({});
  const nextTabNumberRef = useRef(1);

  const addTab = useCallback((shellId?: string) => {
    const available = shellsRef.current;
    const shell =
      available.find((entry) => entry.id === shellId) ??
      available.find((entry) => entry.isDefault) ??
      available[0];
    if (!shell) return;
    const count = (shellTabCountsRef.current[shell.id] ?? 0) + 1;
    shellTabCountsRef.current[shell.id] = count;
    const tab: TerminalTab = {
      id: `terminal-${Date.now()}-${nextTabNumberRef.current++}`,
      shellId: shell.id,
      title: count === 1 ? shell.label : `${shell.label} ${count}`,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const applyShells = (list: TerminalShell[]) => {
      const resolved = list.length > 0 ? list : fallbackShells();
      shellsRef.current = resolved;
      setShells(resolved);
      const preferred =
        resolved.find((entry) => entry.isDefault) ?? resolved[0];
      setNewShellId(preferred.id);
      addTab(preferred.id);
    };
    scriniumIpc
      .listTerminalShells()
      .then((list) => {
        if (!cancelled) applyShells(list);
      })
      .catch(() => {
        if (!cancelled) applyShells(fallbackShells());
      });
    return () => {
      cancelled = true;
    };
  }, [addTab]);

  const closeTab = useCallback(
    (id: string) => {
      const index = tabs.findIndex((tab) => tab.id === id);
      if (index === -1) return;
      const next = tabs.filter((tab) => tab.id !== id);
      setTabs(next);
      if (next.length === 0) {
        setActiveTabId(null);
        onClose();
        return;
      }
      if (activeTabId === id) {
        setActiveTabId(next[Math.min(index, next.length - 1)].id);
      }
    },
    [tabs, activeTabId, onClose]
  );

  const startResize = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = height;
    let lastHeight = startHeight;
    const onMove = (moveEvent: MouseEvent) => {
      lastHeight = clampHeight(startHeight + (startY - moveEvent.clientY));
      setHeight(lastHeight);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      try {
        window.localStorage.setItem(TERMINAL_HEIGHT_KEY, String(lastHeight));
      } catch {
        // Height persistence is best-effort.
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <section
      className="scrinium-terminal-drawer"
      role="region"
      aria-label="Terminal"
      style={{ ...styles.drawer, height: clampHeight(height) }}
    >
      <div
        className="scrinium-terminal-resize"
        onMouseDown={startResize}
        style={styles.resizeHandle}
        title="Drag to resize terminal"
      />
      <div className="scrinium-terminal-header" style={styles.header}>
        <span style={styles.heading}>TERMINAL</span>
        <div
          className="scrinium-terminal-tabs"
          role="tablist"
          aria-label="Terminal sessions"
          style={styles.tabs}
        >
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className="scrinium-terminal-tab"
                data-active={active ? "true" : "false"}
                data-shell={tab.shellId}
                style={{
                  ...styles.tab,
                  background: active
                    ? "var(--ide-side-active)"
                    : "transparent",
                  borderColor: active
                    ? "var(--ide-border-strong)"
                    : "transparent",
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="scrinium-terminal-tab-label"
                  onClick={() => setActiveTabId(tab.id)}
                  style={{
                    ...styles.tabLabel,
                    color: active
                      ? "var(--ide-text-strong)"
                      : "var(--ide-muted)",
                  }}
                >
                  {tab.title}
                </button>
                <button
                  type="button"
                  className="scrinium-terminal-tab-close"
                  aria-label={`Close ${tab.title}`}
                  title={`Close ${tab.title}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(tab.id);
                  }}
                  style={styles.tabClose}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        <div style={styles.actions}>
          <select
            className="scrinium-terminal-shell-picker"
            aria-label="New terminal shell"
            title="Shell for the next terminal tab"
            value={newShellId}
            onChange={(event) => setNewShellId(event.target.value)}
            style={styles.shellPicker}
          >
            {shells.map((shell) => (
              <option key={shell.id} value={shell.id}>
                {shell.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="scrinium-terminal-new"
            onClick={() => addTab(newShellId)}
            disabled={shells.length === 0}
            title="New terminal tab"
            style={styles.headerButton}
          >
            +
          </button>
          <button
            type="button"
            className="scrinium-terminal-close"
            onClick={onClose}
            title="Hide terminal (Ctrl+`)"
            aria-label="Hide terminal"
            style={styles.headerButton}
          >
            ×
          </button>
        </div>
      </div>
      <div className="scrinium-terminal-body" style={styles.body}>
        {tabs.length === 0 ? (
          <div className="scrinium-terminal-loading" style={styles.loading}>
            Starting terminal...
          </div>
        ) : (
          tabs.map((tab) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className="scrinium-terminal-pane"
                data-terminal-id={tab.id}
                data-shell={tab.shellId}
                data-active={active ? "true" : "false"}
                style={{
                  ...styles.pane,
                  display: active ? "block" : "none",
                }}
              >
                <TerminalPane
                  sessionId={tab.id}
                  program={tab.shellId}
                  active={active}
                />
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

const styles: Record<string, React.CSSProperties> = {
  drawer: {
    position: "fixed",
    left: 46,
    right: 0,
    bottom: 24,
    zIndex: 90,
    display: "flex",
    flexDirection: "column",
    background: "#0d0f13",
    color: "var(--ide-text)",
    borderTop: "1px solid var(--ide-border-strong)",
    boxShadow: "0 -8px 24px rgba(0, 0, 0, 0.35)",
    minHeight: MIN_HEIGHT,
  },
  resizeHandle: {
    height: 4,
    flexShrink: 0,
    cursor: "ns-resize",
    background: "transparent",
  },
  header: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    minHeight: 28,
    padding: "2px 8px 4px",
    background: "var(--ide-bar)",
    borderBottom: "1px solid var(--ide-border)",
    flexShrink: 0,
  },
  heading: {
    fontSize: 9,
    fontWeight: 700,
    letterSpacing: "0.1em",
    color: "var(--ide-muted)",
    flexShrink: 0,
  },
  tabs: {
    display: "flex",
    alignItems: "center",
    gap: 3,
    minWidth: 0,
    flex: 1,
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "none",
  },
  tab: {
    display: "flex",
    alignItems: "center",
    borderWidth: 1,
    borderStyle: "solid",
    borderRadius: 4,
    flexShrink: 0,
  },
  tabLabel: {
    border: "none",
    background: "transparent",
    fontFamily: "inherit",
    fontSize: 10.5,
    fontWeight: 600,
    padding: "3px 5px 3px 7px",
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  tabClose: {
    border: "none",
    background: "transparent",
    color: "var(--ide-muted)",
    fontSize: 12,
    lineHeight: 1,
    padding: "2px 5px 3px",
    cursor: "pointer",
  },
  actions: {
    display: "flex",
    alignItems: "center",
    gap: 5,
    marginLeft: "auto",
    flexShrink: 0,
  },
  shellPicker: {
    height: 21,
    maxWidth: 124,
    padding: "0 4px",
    background: "var(--ide-bg)",
    color: "var(--ide-text-soft)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 3,
    fontSize: 10,
    outline: "none",
  },
  headerButton: {
    width: 22,
    height: 21,
    padding: 0,
    background: "var(--ide-btn-bg)",
    color: "var(--ide-text-soft)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 3,
    fontSize: 12,
    lineHeight: 1,
    cursor: "pointer",
    display: "grid",
    placeItems: "center",
  },
  body: {
    flex: 1,
    minHeight: 0,
    position: "relative",
    background: "#0d0f13",
    overflow: "hidden",
  },
  pane: {
    width: "100%",
    height: "100%",
    padding: "4px 6px 4px 8px",
  },
  loading: {
    padding: 12,
    fontSize: 11,
    color: "var(--ide-muted)",
    fontFamily: "'JetBrains Mono', monospace",
  },
};

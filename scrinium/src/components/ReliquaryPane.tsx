import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { scriniumIpc } from "../lib/ipc";

export type ReliquaryMode = "NORMAL" | "INSERT" | "COMMAND";

interface ReliquaryPaneProps {
  sessionId: string;
  filePath: string;
  content: string;
  onContentChange: (next: string) => void;
  onFilePathChange: (next: string) => void;
  onStatus: (msg: string, isError?: boolean) => void;
  onRunShellCommand?: (cmd: string) => Promise<void> | void;
}

const MODE_ACCENT: Record<ReliquaryMode, { bg: string; fg: string; ring: string }> = {
  NORMAL: { bg: "#1e293b", fg: "#e2e8f0", ring: "#475569" },
  INSERT: { bg: "#1d4ed8", fg: "#eff6ff", ring: "#60a5fa" },
  COMMAND: { bg: "#78350f", fg: "#fef3c7", ring: "#f59e0b" },
};

export function ReliquaryPane({
  sessionId,
  filePath,
  content,
  onContentChange,
  onFilePathChange,
  onStatus,
  onRunShellCommand,
}: ReliquaryPaneProps) {
  const [mode, setMode] = useState<ReliquaryMode>("NORMAL");
  const [cursorRow, setCursorRow] = useState(0);
  const [cursorCol, setCursorCol] = useState(0);
  const [cmdBuffer, setCmdBuffer] = useState("");
  const [dirty, setDirty] = useState(false);
  const [history, setHistory] = useState<string[]>([
    `[reliquary] session=${sessionId} — i: insert · Esc: normal · :w save (Layer 1) · :o <path> · !<cmd>`,
  ]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const cmdInputRef = useRef<HTMLInputElement | null>(null);

  const lines = useMemo(() => {
    const split = content.split("\n");
    return split.length > 0 ? split : [""];
  }, [content]);

  const appendHistory = useCallback((line: string) => {
    setHistory((prev) => [...prev.slice(-24), line]);
  }, []);

  const commitLines = useCallback(
    (nextLines: string[]) => {
      onContentChange(nextLines.join("\n"));
      setDirty(true);
    },
    [onContentChange]
  );

  const executeCommand = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      setMode("NORMAL");
      setCmdBuffer("");
      requestAnimationFrame(() => rootRef.current?.focus());

      if (!trimmed) return;

      if (trimmed === "clear") {
        setHistory([]);
        return;
      }

      if (trimmed === "q" || trimmed === "q!") {
        appendHistory("[reliquary] buffer stays mounted; use header toggle for host PTY");
        return;
      }

      if (trimmed === "w" || trimmed === "wq") {
        const verdict = await scriniumIpc.writeWorkspaceFile(filePath, content);
        const rules = verdict.ruleIds?.length ? ` [${verdict.ruleIds.join(", ")}]` : "";
        const layer = verdict.layer ? ` (${verdict.layer})` : "";

        if (verdict.allowed) {
          setDirty(false);
          const warn = verdict.warning ? ` ⚠ ${verdict.warning}` : "";
          onStatus(`Committed ${filePath}${layer}${warn}`, false);
          appendHistory(`✓ "${filePath}" committed${layer}${warn}`);
        } else {
          const reason = verdict.reason ?? "policy check failed";
          const prefix = verdict.decision === "require_approval" ? "APPROVAL REQUIRED" : "BLOCKED";
          onStatus(`${prefix}${rules}: ${reason}`, true);
          appendHistory(`✕ ${prefix}${layer}${rules}: ${reason}`);
        }
        return;
      }

      if (trimmed.startsWith("o ")) {
        const nextPath = trimmed.slice(2).trim();
        if (!nextPath) return;
        const loaded = await scriniumIpc.readWorkspaceFile(nextPath);
        onFilePathChange(nextPath);
        onContentChange(loaded);
        setDirty(false);
        setCursorRow(0);
        setCursorCol(0);
        onStatus(`Loaded ${nextPath}`);
        appendHistory(`opened ${nextPath}`);
        return;
      }

      if (trimmed.startsWith("!")) {
        const shellCmd = trimmed.slice(1).trim();
        if (!shellCmd) return;
        appendHistory(`$ ${shellCmd}`);
        await onRunShellCommand?.(shellCmd);
        return;
      }

      appendHistory(`E492: Unknown Reliquary command: ${trimmed}`);
    },
    [
      appendHistory,
      content,
      filePath,
      onContentChange,
      onFilePathChange,
      onRunShellCommand,
      onStatus,
    ]
  );

  useEffect(() => {
    if (mode === "COMMAND") {
      requestAnimationFrame(() => cmdInputRef.current?.focus());
    }
  }, [mode]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (mode === "COMMAND") return;

    if (e.key === "Escape") {
      e.preventDefault();
      setMode("NORMAL");
      return;
    }

    if (mode === "NORMAL") {
      if (e.key === ":") {
        e.preventDefault();
        setCmdBuffer("");
        setMode("COMMAND");
        return;
      }
      if (e.key === "i") {
        e.preventDefault();
        setMode("INSERT");
        return;
      }
      if (e.key === "h" || e.key === "ArrowLeft") {
        e.preventDefault();
        setCursorCol((c) => Math.max(0, c - 1));
        return;
      }
      if (e.key === "l" || e.key === "ArrowRight") {
        e.preventDefault();
        const maxCol = Math.max(0, (lines[cursorRow]?.length ?? 1) - 1);
        setCursorCol((c) => Math.min(maxCol, c + 1));
        return;
      }
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        setCursorRow((r) => Math.min(lines.length - 1, r + 1));
        return;
      }
      if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        setCursorRow((r) => Math.max(0, r - 1));
        return;
      }
      if (e.key === "x") {
        e.preventDefault();
        const copy = [...lines];
        const line = copy[cursorRow] ?? "";
        if (line.length > 0) {
          copy[cursorRow] = line.slice(0, cursorCol) + line.slice(cursorCol + 1);
          commitLines(copy);
        }
      }
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const copy = [...lines];
    const line = copy[cursorRow] ?? "";

    if (e.key === "Enter") {
      e.preventDefault();
      copy[cursorRow] = line.slice(0, cursorCol);
      copy.splice(cursorRow + 1, 0, line.slice(cursorCol));
      commitLines(copy);
      setCursorRow((r) => r + 1);
      setCursorCol(0);
      return;
    }

    if (e.key === "Backspace") {
      e.preventDefault();
      if (cursorCol > 0) {
        copy[cursorRow] = line.slice(0, cursorCol - 1) + line.slice(cursorCol);
        commitLines(copy);
        setCursorCol((c) => c - 1);
      } else if (cursorRow > 0) {
        const prev = copy[cursorRow - 1] ?? "";
        copy[cursorRow - 1] = prev + line;
        copy.splice(cursorRow, 1);
        commitLines(copy);
        setCursorRow((r) => r - 1);
        setCursorCol(prev.length);
      }
      return;
    }

    if (e.key.length === 1) {
      e.preventDefault();
      copy[cursorRow] = line.slice(0, cursorCol) + e.key + line.slice(cursorCol);
      commitLines(copy);
      setCursorCol((c) => c + 1);
    }
  };

  const accent = MODE_ACCENT[mode];

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      style={{
        display: "grid",
        gridTemplateRows: "32px 1fr 96px 30px",
        height: "100%",
        minHeight: 0,
        background: "#0c0e12",
        color: "#e6e8ec",
        fontFamily:
          'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        fontSize: 13,
        outline: "none",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 12px",
          borderBottom: "1px solid #1f2430",
          background: "#12151b",
          fontSize: 11,
          letterSpacing: "0.06em",
        }}
      >
        <span style={{ color: "#cbd5e1", fontWeight: 600 }}>
          RELIQUARY <span style={{ color: "#64748b" }}>// MODAL BUFFER</span>
        </span>
        <span style={{ color: dirty ? "#fbbf24" : "#64748b" }}>
          {dirty ? "MODIFIED" : "SYNCED"}
        </span>
      </div>

      <div style={{ overflow: "auto", padding: "8px 12px" }}>
        {lines.map((line, rIdx) => (
          <div key={rIdx} style={{ display: "flex", gap: 12, lineHeight: 1.5 }}>
            <span style={{ width: 32, color: "#475569", userSelect: "none" }}>
              {rIdx + 1}
            </span>
            <span style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
              {rIdx === cursorRow ? (
                <>
                  {line.slice(0, cursorCol)}
                  <mark
                    style={{
                      background: mode === "INSERT" ? "#60a5fa" : "#e2e8f0",
                      color: "#0c0e12",
                      padding: 0,
                    }}
                  >
                    {line[cursorCol] ?? " "}
                  </mark>
                  {line.slice(cursorCol + 1)}
                </>
              ) : (
                line || " "
              )}
            </span>
          </div>
        ))}
      </div>

      <div
        style={{
          borderTop: "1px solid #1b202b",
          padding: "6px 12px",
          fontSize: 11,
          color: "#94a3b8",
          overflowY: "auto",
          background: "#0a0c10",
        }}
      >
        {history.map((entry, idx) => (
          <div
            key={idx}
            style={{
              color: entry.includes("BLOCKED")
                ? "#f87171"
                : entry.startsWith("✓")
                  ? "#4ade80"
                  : "#94a3b8",
            }}
          >
            {entry}
          </div>
        ))}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0 10px",
          borderTop: "1px solid #252b38",
          background: "#151922",
          fontSize: 12,
        }}
      >
        <span
          style={{
            padding: "1px 7px",
            borderRadius: 3,
            fontWeight: 700,
            background: accent.bg,
            color: accent.fg,
            border: `1px solid ${accent.ring}`,
          }}
        >
          {mode}
        </span>

        {mode === "COMMAND" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void executeCommand(cmdBuffer);
            }}
            style={{ display: "flex", flex: 1, gap: 4 }}
          >
            <span style={{ color: "#f59e0b" }}>:</span>
            <input
              ref={cmdInputRef}
              value={cmdBuffer}
              onChange={(e) => setCmdBuffer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMode("NORMAL");
                  setCmdBuffer("");
                  requestAnimationFrame(() => rootRef.current?.focus());
                }
              }}
              style={{
                flex: 1,
                background: "transparent",
                border: "none",
                color: "#e6e8ec",
                outline: "none",
                fontFamily: "inherit",
                fontSize: 12,
              }}
            />
          </form>
        ) : (
          <>
            <span style={{ color: "#cbd5e1" }}>{filePath}</span>
            <span style={{ marginLeft: "auto", color: "#94a3b8" }}>
              {cursorRow + 1}:{cursorCol + 1}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
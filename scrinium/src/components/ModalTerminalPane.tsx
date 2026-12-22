import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { scriniumIpc } from "../lib/ipc";

export type VimMode = "NORMAL" | "INSERT" | "COMMAND";

interface ModalTerminalPaneProps {
  sessionId: string;
  filePath: string;
  content: string;
  onContentChange: (next: string) => void;
  onFilePathChange: (next: string) => void;
  onStatus: (msg: string) => void;
  onRunShellCommand?: (cmd: string) => Promise<void> | void;
}

export function ModalTerminalPane({
  sessionId,
  filePath,
  content,
  onContentChange,
  onFilePathChange,
  onStatus,
  onRunShellCommand,
}: ModalTerminalPaneProps) {
  const [mode, setMode] = useState<VimMode>("NORMAL");
  const [cursorRow, setCursorRow] = useState(0);
  const [cursorCol, setCursorCol] = useState(0);
  const [cmdBuffer, setCmdBuffer] = useState("");
  const [outputLog, setOutputLog] = useState<string[]>([
    `[scrinium-vim] session=${sessionId} — i: insert, Esc: normal, :w: Layer-1 save, :o <path>, !<cmd>`,
  ]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const cmdInputRef = useRef<HTMLInputElement | null>(null);

  const lines = useMemo(() => {
    const split = content.split("\n");
    return split.length > 0 ? split : [""];
  }, [content]);

  const appendLog = useCallback((line: string) => {
    setOutputLog((prev) => [...prev.slice(-19), line]);
  }, []);

  const commitLines = useCallback(
    (nextLines: string[]) => {
      onContentChange(nextLines.join("\n"));
    },
    [onContentChange]
  );

  const executeExCommand = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      setMode("NORMAL");
      setCmdBuffer("");
      rootRef.current?.focus();

      if (!trimmed) return;

      if (trimmed === "q" || trimmed === "q!") {
        appendLog("[scrinium-vim] buffer stays mounted in split pane");
        return;
      }

      if (trimmed === "clear") {
        setOutputLog([]);
        return;
      }

      if (trimmed === "w" || trimmed === "wq") {
        const verdict = await scriniumIpc.writeWorkspaceFile(filePath, content);
        if (verdict.allowed) {
          onStatus(`Committed ${filePath}`);
          appendLog(`"${filePath}" written (Layer 1 allowed)`);
        } else {
          const reason = verdict.reason ?? "Layer-1 policy";
          onStatus(`BLOCKED: ${reason}`);
          appendLog(`BLOCKED: ${reason}`);
        }
        return;
      }

      if (trimmed.startsWith("o ")) {
        const nextPath = trimmed.slice(2).trim();
        if (!nextPath) return;
        const loaded = await scriniumIpc.readWorkspaceFile(nextPath);
        onFilePathChange(nextPath);
        onContentChange(loaded);
        setCursorRow(0);
        setCursorCol(0);
        onStatus(`Loaded ${nextPath}`);
        appendLog(`opened ${nextPath}`);
        return;
      }

      if (trimmed.startsWith("!")) {
        const shellCmd = trimmed.slice(1).trim();
        if (!shellCmd) return;
        appendLog(`$ ${shellCmd}`);
        await onRunShellCommand?.(shellCmd);
        return;
      }

      appendLog(`E492: Not a Scrinium command: ${trimmed}`);
    },
    [appendLog, content, filePath, onContentChange, onFilePathChange, onRunShellCommand, onStatus]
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
        return;
      }
      return;
    }

    // INSERT mode
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const copy = [...lines];
    const line = copy[cursorRow] ?? "";

    if (e.key === "Enter") {
      e.preventDefault();
      const before = line.slice(0, cursorCol);
      const after = line.slice(cursorCol);
      copy[cursorRow] = before;
      copy.splice(cursorRow + 1, 0, after);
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

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      style={{
        display: "grid",
        gridTemplateRows: "1fr auto 28px",
        height: "100%",
        minHeight: 0,
        background: "#0d0f13",
        color: "#e6e8ec",
        fontFamily:
          'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        fontSize: 13,
        outline: "none",
      }}
    >
      <div style={{ overflow: "auto", padding: "8px 12px" }}>
        {lines.map((line, rIdx) => (
          <div key={rIdx} style={{ display: "flex", gap: 12, lineHeight: 1.45 }}>
            <span style={{ width: 32, color: "#64748b", userSelect: "none" }}>
              {rIdx + 1}
            </span>
            <span style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
              {rIdx === cursorRow ? (
                <>
                  {line.slice(0, cursorCol)}
                  <mark
                    style={{
                      background: mode === "INSERT" ? "#93c5fd" : "#e6e8ec",
                      color: "#0d0f13",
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
          borderTop: "1px solid #1e2430",
          padding: "4px 12px",
          fontSize: 11,
          color: "#9aa1ad",
          maxHeight: 92,
          overflowY: "auto",
        }}
      >
        {outputLog.map((entry, idx) => (
          <div key={idx}>{entry}</div>
        ))}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0 10px",
          borderTop: "1px solid #2a2e37",
          background: "#181a1f",
          fontSize: 12,
        }}
      >
        <span
          style={{
            padding: "1px 6px",
            borderRadius: 3,
            fontWeight: 700,
            background: mode === "INSERT" ? "#2563eb" : "#334155",
            color: "#f8fafc",
          }}
        >
          {mode}
        </span>

        {mode === "COMMAND" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void executeExCommand(cmdBuffer);
            }}
            style={{ display: "flex", flex: 1, gap: 4 }}
          >
            <span>:</span>
            <input
              ref={cmdInputRef}
              value={cmdBuffer}
              onChange={(e) => setCmdBuffer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMode("NORMAL");
                  setCmdBuffer("");
                  rootRef.current?.focus();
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
            <span style={{ marginLeft: "auto", color: "#9aa1ad" }}>
              {cursorRow + 1}:{cursorCol + 1}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { scriniumIpc, type UnlistenFn } from "../lib/ipc";

interface TerminalPaneProps {
  sessionId: string;
  program: string;
  active?: boolean;
  onResize?: (cols: number, rows: number) => void;
}

export function TerminalPane({
  sessionId,
  program,
  active = true,
  onResize,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onResizeRef = useRef(onResize);
  const fitRef = useRef<((notifyBackend: boolean) => void) | null>(null);
  const focusRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    onResizeRef.current = onResize;
  }, [onResize]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let disposed = false;
    let unlistenOutput: UnlistenFn = () => {};
    let unlistenExit: UnlistenFn = () => {};
    let lastCols = 0;
    let lastRows = 0;

    const isTauri = scriniumIpc.transport === "tauri";

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: {
        background: "#0d0f13",
        foreground: "#e6e8ec",
        cursor: "#93c5fd",
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    focusRef.current = () => term.focus();

    const syncSize = (notifyBackend: boolean) => {
      if (disposed) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      fitAddon.fit();
      const cols = term.cols;
      const rows = term.rows;
      if (cols === lastCols && rows === lastRows) return;
      lastCols = cols;
      lastRows = rows;
      onResizeRef.current?.(cols, rows);
      if (isTauri && notifyBackend) {
        void scriniumIpc.ptyResize(sessionId, cols, rows).catch(() => {});
      }
    };
    fitRef.current = syncSize;

    // Mock-only line buffer (ignored in Tauri mode where raw keystrokes go to portable-pty)
    let lineBuffer = "";
    const writeMockPrompt = () => term.write("scrinium> ");

    const inputDisposable = term.onData((data) => {
      if (isTauri) {
        void scriniumIpc.ptyWrite(sessionId, data).catch((err) => {
          term.writeln(`\r\n\x1b[31m[pty write error] ${String(err)}\x1b[0m`);
        });
        return;
      }

      if (data === "\r") {
        term.writeln("");
        const cmd = lineBuffer.trim();
        lineBuffer = "";
        if (cmd === "clear") {
          term.clear();
        } else if (cmd.length > 0) {
          term.writeln(`mock(${program}): ${cmd}`);
        }
        writeMockPrompt();
        return;
      }

      if (data === "\u007f") {
        if (lineBuffer.length > 0) {
          lineBuffer = lineBuffer.slice(0, -1);
          term.write("\b \b");
        }
        return;
      }

      lineBuffer += data;
      term.write(data);
    });

    const resizeObserver = new ResizeObserver(() => {
      requestAnimationFrame(() => syncSize(true));
    });
    resizeObserver.observe(el);

    const rafId = requestAnimationFrame(async () => {
      syncSize(false);

      if (!isTauri) {
        term.writeln(
          `\x1b[90m[scrinium mock pty] session=${sessionId} shell=${program}\x1b[0m`
        );
        writeMockPrompt();
        return;
      }

      try {
        unlistenOutput = await scriniumIpc.onPtyOutput((payload) => {
          if (!disposed && payload.sessionId === sessionId) {
            term.write(payload.data);
          }
        });
        if (disposed) {
          unlistenOutput();
          return;
        }

        unlistenExit = await scriniumIpc.onPtyExit((payload) => {
          if (!disposed && payload.sessionId === sessionId) {
            term.writeln(
              `\r\n\x1b[90m[pty exited: code=${payload.code ?? "unknown"}]\x1b[0m`
            );
          }
        });
        if (disposed) {
          unlistenOutput();
          unlistenExit();
          return;
        }

        await scriniumIpc.ptySpawn({
          sessionId,
          program,
          cols: term.cols,
          rows: term.rows,
        });
      } catch (err) {
        if (!disposed) {
          term.writeln(`\r\n\x1b[31m[pty spawn failed] ${String(err)}\x1b[0m`);
        }
      }
    });

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      inputDisposable.dispose();
      unlistenOutput();
      unlistenExit();
      if (isTauri) {
        void scriniumIpc.ptyKill(sessionId).catch(() => {});
      }
      fitRef.current = null;
      focusRef.current = null;
      term.dispose();
    };
  }, [sessionId, program]);

  useEffect(() => {
    if (!active) return;
    const raf = requestAnimationFrame(() => {
      fitRef.current?.(true);
      focusRef.current?.();
    });
    return () => cancelAnimationFrame(raf);
  }, [active]);

  return (
    <div
      ref={containerRef}
      className="scrinium-terminal-xterm-host"
      style={{
        width: "100%",
        height: "100%",
        minHeight: 0,
        background: "#0d0f13",
        overflow: "hidden",
      }}
    />
  );
}

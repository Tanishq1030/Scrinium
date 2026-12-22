export interface WriteVerdict {
  allowed: boolean;
  reason?: string;
  layer?: "layer-1" | "layer-2" | "io" | string;
  decision?: "allow" | "block" | "require_approval" | string;
  ruleIds?: string[];
  warning?: string | null;
}

/**
 * Scoped approval for Layer-2 `require_approval` verdicts.
 * Serialized to Rust as camelCase (`WriteApproval` in commands.rs uses
 * `#[serde(rename_all = "camelCase")]`).
 */
export interface WriteApproval {
  relPath: string;
  acknowledgeRuleIds: string[];
  contentSha256: string;
}

export interface PtySpawnRequest {
  sessionId: string;
  program: "cmd.exe" | "powershell.exe" | "git-bash";
  cols: number;
  rows: number;
}

export interface PtyOutputEvent {
  sessionId: string;
  data: string;
}

export interface PtyExitEvent {
  sessionId: string;
  code?: number | null;
}

export type UnlistenFn = () => void;

export interface WriteWorkspaceOptions {
  approval?: WriteApproval;
}

export interface WorkspaceFileNode {
  name: string;
  path: string;
  type: "file" | "folder";
  children?: WorkspaceFileNode[];
  expanded?: boolean;
}

export interface ScriniumIpc {
  readonly transport: "tauri" | "mock";
  listWorkspaceFiles(): Promise<WorkspaceFileNode[]>;
  readWorkspaceFile(path: string): Promise<string>;
  writeWorkspaceFile(path: string, content: string, opts?: WriteWorkspaceOptions): Promise<WriteVerdict>;
  ptySpawn(req: PtySpawnRequest): Promise<void>;
  ptyWrite(sessionId: string, data: string): Promise<void>;
  ptyResize(sessionId: string, cols: number, rows: number): Promise<void>;
  ptyKill(sessionId: string): Promise<void>;
  onPtyOutput(handler: (event: PtyOutputEvent) => void): Promise<UnlistenFn>;
  onPtyExit(handler: (event: PtyExitEvent) => void): Promise<UnlistenFn>;
}

interface TauriWriteResponse {
  allowed?: boolean;
  blocked?: boolean;
  reason?: string;
  layer?: WriteVerdict["layer"];
  decision?: WriteVerdict["decision"];
  ruleIds?: string[];
  warning?: string | null;
}

const memoryFiles = new Map<string, string>([
  [
    "anchor.policy.toml",
    [
      "# Scrinium Layer-1 Mock Policy",
      "max_delete_ratio = 0.5",
      'locked_patterns = [".env", "*.env", ".env.*", "secrets.local.env"]',
      "",
    ].join("\n"),
  ],
]);

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function isProtectedEnvPath(normalized: string): boolean {
  const baseName = normalized.split("/").pop()?.toLowerCase() ?? "";
  if (!baseName) return false;
  if (baseName === ".env" || baseName === "secrets.local.env") return true;
  if (baseName.endsWith(".env")) return true;
  return /^\.env(\..+)?$/i.test(baseName);
}

function hasTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

async function tauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

function normalizeWriteVerdict(
  path: string,
  raw: TauriWriteResponse | boolean | undefined
): WriteVerdict {
  if (typeof raw === "boolean") {
    return raw
      ? { allowed: true }
      : { allowed: false, reason: `Layer-1 write guard blocked ${path}` };
  }
  if (!raw) {
    return { allowed: true };
  }
  if (raw.blocked === true || raw.allowed === false) {
    return {
      allowed: false,
      reason: raw.reason ?? `Layer-1 write guard blocked ${path}`,
      layer: raw.layer,
      decision: raw.decision,
      ruleIds: raw.ruleIds,
      warning: raw.warning,
    };
  }
  return {
    allowed: true,
    reason: raw.reason,
    layer: raw.layer,
    decision: raw.decision,
    ruleIds: raw.ruleIds,
    warning: raw.warning,
  };
}

const mockIpc: ScriniumIpc = {
  transport: "mock",

  async listWorkspaceFiles(): Promise<WorkspaceFileNode[]> {
    return [
      {
        name: "src",
        path: "src",
        type: "folder",
        expanded: true,
        children: [
          { name: "App.tsx", path: "src/App.tsx", type: "file" },
          { name: "lib", path: "src/lib", type: "folder", expanded: true, children: [
            { name: "ipc.ts", path: "src/lib/ipc.ts", type: "file" },
          ]},
        ],
      },
      { name: "anchor.policy.toml", path: "anchor.policy.toml", type: "file" },
      { name: "README.md", path: "README.md", type: "file" },
    ];
  },

  async readWorkspaceFile(path: string): Promise<string> {
    const key = normalizePath(path);
    if (memoryFiles.has(key)) {
      return memoryFiles.get(key)!;
    }
    return `# ${key}\n# Browser mock buffer — wire Tauri invoke() here later.\n`;
  },

  async writeWorkspaceFile(path: string, content: string, _opts?: WriteWorkspaceOptions): Promise<WriteVerdict> {
    const key = normalizePath(path);
    if (!key) {
      return { allowed: false, reason: "Empty workspace path" };
    }
    if (isProtectedEnvPath(key)) {
      return {
        allowed: false,
        reason: `Layer-1 write guard blocked protected path: ${key}`,
        layer: "layer-1",
        decision: "block",
        ruleIds: ["L1-POLICY"],
      };
    }
    if (content.includes("ANCHOR_BYPASS")) {
      return {
        allowed: false,
        reason: "Explicit ANCHOR_BYPASS marker disallowed",
        layer: "layer-2",
        decision: "block",
        ruleIds: ["AUDIT-001"],
      };
    }
    memoryFiles.set(key, content);
    // For mock, approval is accepted but has no effect - the real enforcement happens in Rust
    return { allowed: true, layer: "layer-2", decision: "allow", ruleIds: [] };
  },

  async ptySpawn(): Promise<void> {
    // Browser mode uses TerminalPane's local mock PTY.
  },

  async ptyWrite(): Promise<void> {
    // No-op in browser mock mode.
  },

  async ptyResize(): Promise<void> {
    // No-op in browser mock mode.
  },

  async ptyKill(): Promise<void> {
    // No-op in browser mock mode.
  },

  async onPtyOutput(): Promise<UnlistenFn> {
    return () => {};
  },

  async onPtyExit(): Promise<UnlistenFn> {
    return () => {};
  },
};

const tauriIpc: ScriniumIpc = {
  transport: "tauri",

  async listWorkspaceFiles(): Promise<WorkspaceFileNode[]> {
    return tauriInvoke<WorkspaceFileNode[]>("list_workspace_files");
  },

  async readWorkspaceFile(path: string): Promise<string> {
    const normalized = normalizePath(path);
    return tauriInvoke<string>("read_workspace_file", {
      relPath: normalized,
    });
  },

  async writeWorkspaceFile(path: string, content: string, opts?: WriteWorkspaceOptions): Promise<WriteVerdict> {
    const normalized = normalizePath(path);
    if (!normalized) {
      return { allowed: false, reason: "Empty workspace path" };
    }
    try {
      const res = await tauriInvoke<TauriWriteResponse | boolean>(
        "write_workspace_file",
        { relPath: normalized, content, approval: opts?.approval }
      );
      return normalizeWriteVerdict(normalized, res);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.toUpperCase().includes("BLOCKED")) {
        return { allowed: false, reason: message };
      }
      throw err;
    }
  },

  async ptySpawn(req: PtySpawnRequest): Promise<void> {
    await tauriInvoke("pty_spawn", {
      sessionId: req.sessionId,
      program: req.program,
      cols: req.cols,
      rows: req.rows,
    });
  },

  async ptyWrite(sessionId: string, data: string): Promise<void> {
    await tauriInvoke("pty_write", { sessionId, data });
  },

  async ptyResize(sessionId: string, cols: number, rows: number): Promise<void> {
    await tauriInvoke("pty_resize", { sessionId, cols, rows });
  },

  async ptyKill(sessionId: string): Promise<void> {
    await tauriInvoke("pty_kill", { sessionId });
  },

  async onPtyOutput(handler: (event: PtyOutputEvent) => void): Promise<UnlistenFn> {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<PtyOutputEvent>("pty:output", (e) => handler(e.payload));
  },

  async onPtyExit(handler: (event: PtyExitEvent) => void): Promise<UnlistenFn> {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<PtyExitEvent>("pty:exit", (e) => handler(e.payload));
  },
};

export const scriniumIpc: ScriniumIpc = hasTauriRuntime() ? tauriIpc : mockIpc;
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

export interface TerminalShell {
  id: string;
  label: string;
  isDefault: boolean;
}

export interface PtySpawnRequest {
  sessionId: string;
  program: string;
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
  /** When true the write is rejected if the target already exists (New File). */
  createOnly?: boolean;
}

export interface WorkspaceFileNode {
  name: string;
  path: string;
  type: "file" | "folder";
  children?: WorkspaceFileNode[];
  expanded?: boolean;
}

export interface WorkspaceInfo {
  /** Absolute folder path for native workspaces; a display path in mock mode. */
  root: string;
  name: string;
  policyPath: string | null;
}

export interface SearchMatch {
  /** 1-based line number. */
  line: number;
  /** 1-based column within the line. */
  column: number;
  /** Trimmed preview of the matched line. */
  preview: string;
  /** UTF-16 offsets of the matched text inside `preview`, for highlighting. */
  highlightStart: number | null;
  highlightEnd: number | null;
}

export interface SearchFileResult {
  path: string;
  matches: SearchMatch[];
}

export interface SearchResponse {
  results: SearchFileResult[];
  truncated: boolean;
}

export interface SearchWorkspaceOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  useRegex?: boolean;
  includeGlobs?: string[];
  excludeGlobs?: string[];
}

export interface ReplaceFileResult {
  path: string;
  replacements: number;
  allowed: boolean;
  layer: string;
  decision: string;
  ruleIds: string[];
  reason?: string | null;
  warning?: string | null;
}

export interface ReplaceResponse {
  files: ReplaceFileResult[];
  replacedFiles: number;
  totalReplacements: number;
  blockedFiles: number;
}

export interface SessionState {
  openTabs: string[];
  activeTab: string | null;
}

export interface AuditHistoryEntry {
  time: string;
  path: string;
  decision: string;
  ruleIds: string[];
  layer: string;
  tone: string;
  timestamp?: number | null;
  reason?: string | null;
}

export interface ScriniumIpc {
  readonly transport: "tauri" | "mock";
  getWorkspaceInfo(): Promise<WorkspaceInfo>;
  openWorkspace(path: string): Promise<WorkspaceInfo>;
  getRecentWorkspaces(): Promise<string[]>;
  getSessionState(): Promise<SessionState>;
  saveSessionState(state: SessionState): Promise<void>;
  getAuditHistory(): Promise<AuditHistoryEntry[]>;
  appendAuditHistory(entry: AuditHistoryEntry): Promise<AuditHistoryEntry[]>;
  clearAuditHistory(): Promise<void>;
  exportAuditHistory(entries: AuditHistoryEntry[]): Promise<string>;
  listWorkspaceFiles(): Promise<WorkspaceFileNode[]>;
  listWorkspaceFolder(relPath: string): Promise<WorkspaceFileNode[]>;
  searchWorkspaceFiles(
    query: string,
    opts?: SearchWorkspaceOptions
  ): Promise<SearchResponse>;
  replaceWorkspaceFiles(
    query: string,
    replacement: string,
    opts?: SearchWorkspaceOptions
  ): Promise<ReplaceResponse>;
  readWorkspaceFile(path: string): Promise<string>;
  readWorkspaceFileBytes(path: string): Promise<Uint8Array>;
  writeWorkspaceFile(path: string, content: string, opts?: WriteWorkspaceOptions): Promise<WriteVerdict>;
  createWorkspaceFolder(path: string): Promise<WriteVerdict>;
  renameWorkspaceEntry(oldPath: string, newPath: string): Promise<WriteVerdict>;
  deleteWorkspaceEntry(path: string): Promise<WriteVerdict>;
  listTerminalShells(): Promise<TerminalShell[]>;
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

const mockFiles = new Map<string, string>([
  [
    "src/App.tsx",
    "// Browser mock buffer — wire Tauri invoke() here later.\nexport default function App() {\n  return null;\n}\n",
  ],
  [
    "src/lib/ipc.ts",
    "// Browser mock buffer — wire Tauri invoke() here later.\nexport const transport = \"mock\";\n",
  ],
  [
    "anchor.policy.toml",
    [
      "# Scrinium Layer-1 Mock Policy",
      "max_delete_ratio = 0.5",
      'locked_patterns = [".env", "*.env", ".env.*", "secrets.local.env"]',
      "",
    ].join("\n"),
  ],
  ["README.md", "# README.md\n\nBrowser mock workspace.\n"],
  [
    "src/assets/logo.svg",
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120">\n  <rect width="240" height="120" rx="14" fill="#202021"/>\n  <circle cx="58" cy="60" r="28" fill="#d9534a"/>\n  <text x="100" y="68" fill="#dcdcdc" font-family="sans-serif" font-size="24">Scrinium</text>\n</svg>\n',
  ],
]);
const mockFolders = new Set<string>(["src", "src/lib", "src/assets"]);

let mockWorkspace: WorkspaceInfo = {
  root: "scrinium-mock-workspace",
  name: "scrinium-mock-workspace",
  policyPath: "scrinium-mock-workspace/anchor.policy.toml",
};
let mockRecentWorkspaces: string[] = [mockWorkspace.root];
const mockSessions = new Map<string, SessionState>();
const mockAuditHistory = new Map<string, AuditHistoryEntry[]>();

function workspaceNameFromPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed ?? "workspace";
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function splitMockGlobs(raw: string[] | undefined): string[] {
  const patterns: string[] = [];
  for (const entry of raw ?? []) {
    let current = "";
    let depth = 0;
    for (const ch of entry) {
      if (ch === "{") {
        depth += 1;
        current += ch;
      } else if (ch === "}") {
        depth = Math.max(0, depth - 1);
        current += ch;
      } else if ((ch === "," || ch === ";" || ch === "\n" || ch === "\r") && depth === 0) {
        if (current.trim()) patterns.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    if (current.trim()) patterns.push(current.trim());
  }
  return patterns;
}

function mockGlobToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close === -1) {
        source += "\\{";
      } else {
        const inner = pattern.slice(i + 1, close);
        source += `(?:${inner
          .split(",")
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|")})`;
        i = close;
      }
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`, "i");
}

function mockGlobAllows(relPath: string, opts?: SearchWorkspaceOptions): boolean {
  const compile = (raw: string[] | undefined) =>
    splitMockGlobs(raw)
      .map((pattern) => {
        const normalized = pattern
          .replace(/\\/g, "/")
          .replace(/^(\.\/)+/, "")
          .replace(/^\/+/, "");
        return {
          regex: mockGlobToRegExp(normalized),
          basename: !normalized.includes("/"),
        };
      })
      .filter((entry) => entry.regex.source !== "^$");
  const include = compile(opts?.includeGlobs);
  const exclude = compile(opts?.excludeGlobs);
  const fileName = relPath.split("/").pop() ?? relPath;
  const matches = (entries: ReturnType<typeof compile>) =>
    entries.some((entry) =>
      entry.basename ? entry.regex.test(fileName) : entry.regex.test(relPath)
    );
  if (include.length > 0 && !matches(include)) return false;
  return !matches(exclude);
}

function mockSearchRegex(query: string, opts?: SearchWorkspaceOptions): RegExp {
  const source = opts?.useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(source, opts?.caseSensitive ? "g" : "gi");
  } catch (err) {
    throw new Error(`Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isMockWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

function mockWholeWordOk(line: string, index: number, length: number): boolean {
  return (
    !isMockWordChar(line[index - 1]) && !isMockWordChar(line[index + length])
  );
}

function searchMockFiles(query: string, opts?: SearchWorkspaceOptions): SearchResponse {
  if (!query) return { results: [], truncated: false };
  const regex = mockSearchRegex(query, opts);
  const wholeWord = opts?.wholeWord ?? false;
  const results: SearchFileResult[] = [];
  let total = 0;
  let truncated = false;

  const entries = [...mockFiles.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [filePath, content] of entries) {
    if (content.includes("\0")) continue;
    if (!mockGlobAllows(filePath, opts)) continue;
    const matches: SearchMatch[] = [];
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      regex.lastIndex = 0;
      let match: RegExpExecArray | null = null;
      let accepted: RegExpExecArray | null = null;
      while ((match = regex.exec(line)) !== null) {
        if (match[0].length === 0) {
          regex.lastIndex += 1;
          continue;
        }
        if (wholeWord && !mockWholeWordOk(line, match.index, match[0].length)) {
          continue;
        }
        accepted = match;
        break;
      }
      if (!accepted) continue;
      const trimmed = line.trim();
      const chars = Array.from(trimmed);
      const preview =
        chars.length > 240 ? `${chars.slice(0, 240).join("")}…` : chars.join("");
      const foundAt = preview.indexOf(accepted[0]);
      matches.push({
        line: i + 1,
        column: accepted.index + 1,
        preview,
        highlightStart: foundAt === -1 ? null : foundAt,
        highlightEnd:
          foundAt === -1 ? null : foundAt + accepted[0].length,
      });
      total++;
      if (total >= 200) {
        truncated = true;
        break;
      }
    }
    if (matches.length > 0) results.push({ path: filePath, matches });
    if (truncated) break;
  }
  return { results, truncated };
}

function expandMockReplacement(replacement: string, match: RegExpExecArray): string {
  return replacement.replace(/\$(\$|&|\d{1,2})/g, (whole, token: string) => {
    if (token === "$") return "$";
    if (token === "&") return match[0];
    const index = Number(token);
    return index > 0 && index < match.length ? (match[index] ?? "") : whole;
  });
}

async function replaceMockFiles(
  query: string,
  replacement: string,
  opts?: SearchWorkspaceOptions
): Promise<ReplaceResponse> {
  const response: ReplaceResponse = {
    files: [],
    replacedFiles: 0,
    totalReplacements: 0,
    blockedFiles: 0,
  };
  if (!query) return response;
  const regex = mockSearchRegex(query, opts);
  const wholeWord = opts?.wholeWord ?? false;
  const entries = [...mockFiles.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [filePath, content] of entries) {
    if (content.includes("\0")) continue;
    if (!mockGlobAllows(filePath, opts)) continue;
    let next = "";
    let replacements = 0;
    let last = 0;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      if (wholeWord && !mockWholeWordOk(content, match.index, match[0].length)) {
        continue;
      }
      next += content.slice(last, match.index) + expandMockReplacement(replacement, match);
      last = match.index + match[0].length;
      replacements += 1;
    }
    if (replacements > 0) next += content.slice(last);
    if (replacements === 0) continue;
    let verdict: WriteVerdict;
    try {
      verdict = await mockIpc.writeWorkspaceFile(filePath, next);
    } catch (err) {
      verdict = {
        allowed: false,
        layer: "io",
        decision: "block",
        ruleIds: [],
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    response.files.push({
      path: filePath,
      replacements,
      allowed: verdict.allowed,
      layer: verdict.layer ?? "layer-1",
      decision: verdict.decision ?? (verdict.allowed ? "allow" : "block"),
      ruleIds: verdict.ruleIds ?? [],
      reason: verdict.reason,
      warning: verdict.warning,
    });
    if (verdict.allowed) {
      response.replacedFiles += 1;
      response.totalReplacements += replacements;
    } else {
      response.blockedFiles += 1;
    }
  }
  return response;
}

function isSafeMockPath(normalized: string): boolean {
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    return false;
  }
  return normalized.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isProtectedEnvPath(normalized: string): boolean {
  const baseName = normalized.split("/").pop()?.toLowerCase() ?? "";
  if (!baseName) return false;
  if (baseName === ".env" || baseName === "secrets.local.env") return true;
  if (baseName.endsWith(".env")) return true;
  return /^\.env(\..+)?$/i.test(baseName);
}

function mockBlock(layer: string, ruleId: string, reason: string): WriteVerdict {
  return {
    allowed: false,
    reason,
    layer,
    decision: "block",
    ruleIds: [ruleId],
  };
}

function mockAllow(layer: string): WriteVerdict {
  return { allowed: true, layer, decision: "allow", ruleIds: [] };
}

function addMockParentFolders(path: string): void {
  const parts = path.split("/");
  parts.pop();
  for (let i = 1; i <= parts.length; i++) {
    mockFolders.add(parts.slice(0, i).join("/"));
  }
}

function hasMockFileAncestor(path: string): boolean {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    if (mockFiles.has(parts.slice(0, i).join("/"))) return true;
  }
  return false;
}

function mockPathExists(path: string): boolean {
  if (mockFiles.has(path) || mockFolders.has(path)) return true;
  return [...mockFiles.keys()].some((file) => file.startsWith(`${path}/`));
}

function mockLineCount(text: string): number {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized === "") return 0;
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

function mockDeleteRatioAllowed(existing: string, nextContent = ""): boolean {
  const oldLines = mockLineCount(existing);
  if (oldLines === 0) return true;
  const newLines = mockLineCount(nextContent);
  const deleted = Math.max(0, oldLines - newLines);
  return deleted / oldLines <= 0.5;
}

function buildMockTree(): WorkspaceFileNode[] {
  const nodes = new Map<string, WorkspaceFileNode>();
  const roots: WorkspaceFileNode[] = [];

  function attach(parentPath: string, node: WorkspaceFileNode): void {
    if (!parentPath) {
      roots.push(node);
      return;
    }
    let parent = nodes.get(parentPath);
    if (!parent) parent = ensureFolder(parentPath);
    parent.children!.push(node);
  }

  function ensureFolder(path: string): WorkspaceFileNode {
    const existing = nodes.get(path);
    if (existing) return existing;
    const folder: WorkspaceFileNode = {
      name: path.split("/").pop() ?? path,
      path,
      type: "folder",
      children: [],
      expanded: true,
    };
    nodes.set(path, folder);
    const slash = path.lastIndexOf("/");
    attach(slash === -1 ? "" : path.slice(0, slash), folder);
    return folder;
  }

  mockFolders.forEach((folder) => ensureFolder(folder));
  mockFiles.forEach((_content, filePath) => {
    const slash = filePath.lastIndexOf("/");
    const parent = slash === -1 ? "" : filePath.slice(0, slash);
    const node: WorkspaceFileNode = {
      name: filePath.split("/").pop() ?? filePath,
      path: filePath,
      type: "file",
    };
    attach(parent, node);
  });

  function sortNodes(list: WorkspaceFileNode[]): void {
    list.sort((a, b) => {
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    list.forEach((node) => {
      if (node.children) sortNodes(node.children);
    });
  }
  sortNodes(roots);
  return roots;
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

  async getWorkspaceInfo(): Promise<WorkspaceInfo> {
    return { ...mockWorkspace };
  },

  async openWorkspace(path: string): Promise<WorkspaceInfo> {
    const trimmed = path.trim().replace(/[\\/]+$/, "");
    if (!trimmed) {
      throw new Error("Workspace path is empty");
    }
    const name = workspaceNameFromPath(trimmed);
    mockWorkspace = {
      root: trimmed,
      name,
      policyPath: `${trimmed}/anchor.policy.toml`,
    };
    mockRecentWorkspaces = [
      trimmed,
      ...mockRecentWorkspaces.filter((entry) => entry !== trimmed),
    ].slice(0, 8);
    return { ...mockWorkspace };
  },

  async getRecentWorkspaces(): Promise<string[]> {
    return [...mockRecentWorkspaces];
  },

  async getSessionState(): Promise<SessionState> {
    const session = mockSessions.get(mockWorkspace.root);
    return session
      ? { openTabs: [...session.openTabs], activeTab: session.activeTab }
      : { openTabs: [], activeTab: null };
  },

  async saveSessionState(state: SessionState): Promise<void> {
    const openTabs = [...new Set(state.openTabs)].slice(0, 32);
    const activeTab =
      state.activeTab && openTabs.includes(state.activeTab)
        ? state.activeTab
        : null;
    if (openTabs.length === 0) {
      mockSessions.delete(mockWorkspace.root);
    } else {
      mockSessions.set(mockWorkspace.root, { openTabs, activeTab });
    }
  },

  async getAuditHistory(): Promise<AuditHistoryEntry[]> {
    return [...(mockAuditHistory.get(mockWorkspace.root) ?? [])];
  },

  async appendAuditHistory(entry: AuditHistoryEntry): Promise<AuditHistoryEntry[]> {
    const next = [entry, ...(mockAuditHistory.get(mockWorkspace.root) ?? [])].slice(
      0,
      500
    );
    mockAuditHistory.set(mockWorkspace.root, next);
    return [...next];
  },

  async clearAuditHistory(): Promise<void> {
    mockAuditHistory.delete(mockWorkspace.root);
  },

  async exportAuditHistory(entries: AuditHistoryEntry[]): Promise<string> {
    return `scrinium-mock-audit-${Date.now()}.json (${entries.length} entries)`;
  },

  async listWorkspaceFiles(): Promise<WorkspaceFileNode[]> {
    return buildMockTree();
  },

  async listWorkspaceFolder(relPath: string): Promise<WorkspaceFileNode[]> {
    const key = normalizePath(relPath).replace(/\/+$/, "");
    const stack = [...buildMockTree()];
    let found: WorkspaceFileNode | null = null;
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.path === key) {
        found = node;
        break;
      }
      if (node.children) stack.push(...node.children);
    }
    if (!found) throw new Error(`Folder not found: ${key}`);
    if (found.type !== "folder") throw new Error(`Not a folder: ${key}`);
    return found.children ?? [];
  },

  async searchWorkspaceFiles(
    query: string,
    opts?: SearchWorkspaceOptions
  ): Promise<SearchResponse> {
    return searchMockFiles(query, opts);
  },

  async replaceWorkspaceFiles(
    query: string,
    replacement: string,
    opts?: SearchWorkspaceOptions
  ): Promise<ReplaceResponse> {
    return replaceMockFiles(query, replacement, opts);
  },

  async readWorkspaceFile(path: string): Promise<string> {
    const key = normalizePath(path);
    if (mockFiles.has(key)) {
      return mockFiles.get(key)!;
    }
    return `# ${key}\n# Browser mock buffer — wire Tauri invoke() here later.\n`;
  },

  async readWorkspaceFileBytes(path: string): Promise<Uint8Array> {
    const key = normalizePath(path);
    const text = mockFiles.get(key);
    if (text === undefined) {
      throw new Error(`File not available in browser mock workspace: ${key}`);
    }
    return new TextEncoder().encode(text);
  },

  async writeWorkspaceFile(
    path: string,
    content: string,
    opts?: WriteWorkspaceOptions
  ): Promise<WriteVerdict> {
    const key = normalizePath(path);
    if (!isSafeMockPath(key)) {
      return mockBlock("layer-1", "L1-PATH", `Layer-1 write guard blocked path outside workspace: ${key}`);
    }
    if (opts?.createOnly && (mockFiles.has(key) || mockFolders.has(key))) {
      throw new Error(`Path already exists: ${key}`);
    }
    if (hasMockFileAncestor(key)) {
      throw new Error(`Cannot create file under a file path: ${key}`);
    }
    if (isProtectedEnvPath(key)) {
      return mockBlock(
        "layer-1",
        "L1-POLICY",
        `Layer-1 write guard blocked protected path: ${key}`
      );
    }
    if (mockFiles.has(key)) {
      const existing = mockFiles.get(key)!;
      if (!mockDeleteRatioAllowed(existing, content)) {
        return mockBlock(
          "layer-1",
          "L1-POLICY",
          `Layer-1 write guard blocked ${key}: delete ratio exceeds maximum`
        );
      }
    }
    if (content.includes("ANCHOR_BYPASS")) {
      return mockBlock("layer-2", "AUDIT-001", "Explicit ANCHOR_BYPASS marker disallowed");
    }
    addMockParentFolders(key);
    mockFiles.set(key, content);
    // For mock, approval is accepted but has no effect - the real enforcement happens in Rust
    return mockAllow("layer-2");
  },

  async createWorkspaceFolder(path: string): Promise<WriteVerdict> {
    const key = normalizePath(path);
    if (!isSafeMockPath(key)) {
      return mockBlock("layer-1", "L1-PATH", `Layer-1 write guard blocked path outside workspace: ${key}`);
    }
    if (isProtectedEnvPath(key)) {
      return mockBlock(
        "layer-1",
        "L1-POLICY",
        `Layer-1 write guard blocked protected path: ${key}`
      );
    }
    if (mockPathExists(key)) {
      throw new Error(`Path already exists: ${key}`);
    }
    if (hasMockFileAncestor(key)) {
      throw new Error(`Cannot create folder under a file path: ${key}`);
    }
    addMockParentFolders(key);
    mockFolders.add(key);
    return mockAllow("layer-1");
  },

  async renameWorkspaceEntry(oldPath: string, newPath: string): Promise<WriteVerdict> {
    const oldKey = normalizePath(oldPath);
    const newKey = normalizePath(newPath);
    if (!isSafeMockPath(oldKey) || !isSafeMockPath(newKey)) {
      const blocked = !isSafeMockPath(oldKey) ? oldKey : newKey;
      return mockBlock(
        "layer-1",
        "L1-PATH",
        `Layer-1 write guard blocked path outside workspace: ${blocked}`
      );
    }
    if (oldKey === newKey) {
      throw new Error("New path is the same as the current path");
    }
    if (isProtectedEnvPath(oldKey) || isProtectedEnvPath(newKey)) {
      const blocked = isProtectedEnvPath(oldKey) ? oldKey : newKey;
      return mockBlock(
        "layer-1",
        "L1-POLICY",
        `Layer-1 write guard blocked protected path: ${blocked}`
      );
    }
    const oldIsFile = mockFiles.has(oldKey);
    const oldIsFolder = mockPathExists(oldKey) && !oldIsFile;
    if (!oldIsFile && !oldIsFolder) {
      throw new Error(`Path not found: ${oldKey}`);
    }
    if (newKey.startsWith(`${oldKey}/`)) {
      throw new Error("Cannot move a folder into itself");
    }
    if (mockPathExists(newKey)) {
      throw new Error(`Path already exists: ${newKey}`);
    }
    if (hasMockFileAncestor(newKey)) {
      throw new Error(`Cannot create entry under a file path: ${newKey}`);
    }

    if (oldIsFile) {
      const content = mockFiles.get(oldKey)!;
      mockFiles.delete(oldKey);
      addMockParentFolders(newKey);
      mockFiles.set(newKey, content);
      return mockAllow("layer-1");
    }

    const filesToMove = [...mockFiles.keys()].filter((file) => file.startsWith(`${oldKey}/`));
    const foldersToMove = [...mockFolders].filter(
      (folder) => folder === oldKey || folder.startsWith(`${oldKey}/`)
    );
    for (const entry of [...filesToMove, ...foldersToMove]) {
      if (isProtectedEnvPath(entry)) {
        return mockBlock(
          "layer-1",
          "L1-POLICY",
          `Layer-1 write guard blocked protected path: ${entry}`
        );
      }
    }
    foldersToMove.forEach((folder) => mockFolders.delete(folder));
    for (const file of filesToMove) {
      const content = mockFiles.get(file)!;
      mockFiles.delete(file);
      const nextFile = newKey + file.slice(oldKey.length);
      addMockParentFolders(nextFile);
      mockFiles.set(nextFile, content);
    }
    foldersToMove.forEach((folder) => {
      const nextFolder = newKey + folder.slice(oldKey.length);
      addMockParentFolders(nextFolder);
      mockFolders.add(nextFolder);
    });
    return mockAllow("layer-1");
  },

  async deleteWorkspaceEntry(path: string): Promise<WriteVerdict> {
    const key = normalizePath(path);
    if (!isSafeMockPath(key)) {
      return mockBlock("layer-1", "L1-PATH", `Layer-1 write guard blocked path outside workspace: ${key}`);
    }
    if (isProtectedEnvPath(key)) {
      return mockBlock(
        "layer-1",
        "L1-POLICY",
        `Layer-1 write guard blocked protected path: ${key}`
      );
    }
    const isFile = mockFiles.has(key);
    const isFolder = mockPathExists(key) && !isFile;
    if (!isFile && !isFolder) {
      throw new Error(`Path not found: ${key}`);
    }

    if (isFile) {
      if (!mockDeleteRatioAllowed(mockFiles.get(key)!)) {
        return mockBlock(
          "layer-1",
          "L1-POLICY",
          `Layer-1 write guard blocked ${key}: delete ratio exceeds maximum`
        );
      }
      mockFiles.delete(key);
      return mockAllow("layer-1");
    }

    const filesToDelete = [...mockFiles.keys()].filter((file) => file.startsWith(`${key}/`));
    const foldersToDelete = [...mockFolders].filter(
      (folder) => folder === key || folder.startsWith(`${key}/`)
    );
    for (const entry of [...filesToDelete, ...foldersToDelete]) {
      if (isProtectedEnvPath(entry)) {
        return mockBlock(
          "layer-1",
          "L1-POLICY",
          `Layer-1 write guard blocked protected path: ${entry}`
        );
      }
    }
    for (const file of filesToDelete) {
      if (!mockDeleteRatioAllowed(mockFiles.get(file)!)) {
        return mockBlock(
          "layer-1",
          "L1-POLICY",
          `Layer-1 write guard blocked ${file}: delete ratio exceeds maximum`
        );
      }
    }
    filesToDelete.forEach((file) => mockFiles.delete(file));
    foldersToDelete.forEach((folder) => mockFolders.delete(folder));
    return mockAllow("layer-1");
  },

  async listTerminalShells(): Promise<TerminalShell[]> {
    return [
      { id: "powershell.exe", label: "PowerShell", isDefault: true },
      { id: "cmd.exe", label: "Command Prompt", isDefault: false },
      { id: "git-bash", label: "Git Bash", isDefault: false },
    ];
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

  async getWorkspaceInfo(): Promise<WorkspaceInfo> {
    return tauriInvoke<WorkspaceInfo>("get_workspace_info");
  },

  async openWorkspace(path: string): Promise<WorkspaceInfo> {
    return tauriInvoke<WorkspaceInfo>("open_workspace", { path });
  },

  async getRecentWorkspaces(): Promise<string[]> {
    return tauriInvoke<string[]>("get_recent_workspaces");
  },

  async getSessionState(): Promise<SessionState> {
    return tauriInvoke<SessionState>("get_session_state");
  },

  async saveSessionState(state: SessionState): Promise<void> {
    await tauriInvoke("save_session_state", {
      openTabs: state.openTabs,
      activeTab: state.activeTab,
    });
  },

  async getAuditHistory(): Promise<AuditHistoryEntry[]> {
    return tauriInvoke<AuditHistoryEntry[]>("get_audit_history");
  },

  async appendAuditHistory(entry: AuditHistoryEntry): Promise<AuditHistoryEntry[]> {
    return tauriInvoke<AuditHistoryEntry[]>("append_audit_history", { entry });
  },

  async clearAuditHistory(): Promise<void> {
    await tauriInvoke("clear_audit_history");
  },

  async exportAuditHistory(entries: AuditHistoryEntry[]): Promise<string> {
    return tauriInvoke<string>("export_audit_history", { entries });
  },

  async listWorkspaceFiles(): Promise<WorkspaceFileNode[]> {
    return tauriInvoke<WorkspaceFileNode[]>("list_workspace_files");
  },

  async listWorkspaceFolder(relPath: string): Promise<WorkspaceFileNode[]> {
    return tauriInvoke<WorkspaceFileNode[]>("list_workspace_folder", {
      relPath: normalizePath(relPath),
    });
  },

  async searchWorkspaceFiles(
    query: string,
    opts?: SearchWorkspaceOptions
  ): Promise<SearchResponse> {
    return tauriInvoke<SearchResponse>("search_workspace_files", {
      query,
      options: {
        caseSensitive: opts?.caseSensitive ?? false,
        wholeWord: opts?.wholeWord ?? false,
        useRegex: opts?.useRegex ?? false,
        includeGlobs: opts?.includeGlobs ?? [],
        excludeGlobs: opts?.excludeGlobs ?? [],
      },
    });
  },

  async replaceWorkspaceFiles(
    query: string,
    replacement: string,
    opts?: SearchWorkspaceOptions
  ): Promise<ReplaceResponse> {
    return tauriInvoke<ReplaceResponse>("replace_workspace_files", {
      query,
      replacement,
      options: {
        caseSensitive: opts?.caseSensitive ?? false,
        wholeWord: opts?.wholeWord ?? false,
        useRegex: opts?.useRegex ?? false,
        includeGlobs: opts?.includeGlobs ?? [],
        excludeGlobs: opts?.excludeGlobs ?? [],
      },
    });
  },

  async readWorkspaceFile(path: string): Promise<string> {
    const normalized = normalizePath(path);
    return tauriInvoke<string>("read_workspace_file", {
      relPath: normalized,
    });
  },

  async readWorkspaceFileBytes(path: string): Promise<Uint8Array> {
    const normalized = normalizePath(path);
    const raw = await tauriInvoke<ArrayBuffer | Uint8Array | number[]>(
      "read_workspace_file_bytes",
      { relPath: normalized }
    );
    if (raw instanceof ArrayBuffer) {
      return new Uint8Array(raw);
    }
    if (ArrayBuffer.isView(raw)) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    return new Uint8Array(raw);
  },

  async writeWorkspaceFile(path: string, content: string, opts?: WriteWorkspaceOptions): Promise<WriteVerdict> {
    const normalized = normalizePath(path);
    if (!normalized) {
      return { allowed: false, reason: "Empty workspace path" };
    }
    try {
      const res = await tauriInvoke<TauriWriteResponse | boolean>(
        "write_workspace_file",
        {
          relPath: normalized,
          content,
          approval: opts?.approval,
          createOnly: opts?.createOnly,
        }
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

  async createWorkspaceFolder(path: string): Promise<WriteVerdict> {
    const normalized = normalizePath(path);
    const res = await tauriInvoke<TauriWriteResponse>(
      "create_workspace_folder",
      { relPath: normalized }
    );
    return normalizeWriteVerdict(normalized, res);
  },

  async renameWorkspaceEntry(oldPath: string, newPath: string): Promise<WriteVerdict> {
    const oldNormalized = normalizePath(oldPath);
    const newNormalized = normalizePath(newPath);
    const res = await tauriInvoke<TauriWriteResponse>(
      "rename_workspace_entry",
      { oldPath: oldNormalized, newPath: newNormalized }
    );
    return normalizeWriteVerdict(newNormalized, res);
  },

  async deleteWorkspaceEntry(path: string): Promise<WriteVerdict> {
    const normalized = normalizePath(path);
    const res = await tauriInvoke<TauriWriteResponse>(
      "delete_workspace_entry",
      { relPath: normalized }
    );
    return normalizeWriteVerdict(normalized, res);
  },

  async listTerminalShells(): Promise<TerminalShell[]> {
    return tauriInvoke<TerminalShell[]>("list_terminal_shells");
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
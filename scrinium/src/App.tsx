import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Editor, { type Monaco } from "@monaco-editor/react";
import YggdrasilExplorer, {
  type WorkspaceNode,
} from "./components/YggdrasilExplorer";
import {
  scriniumIpc,
  type WriteVerdict,
  type WriteApproval,
  type WriteWorkspaceOptions,
} from "./lib/ipc";
import {
  THEMES,
  applyThemeToDocument,
  defineScriniumMonacoThemes,
  getStoredThemeId,
  getTheme,
  monacoThemeName,
  saveThemeId,
  type ThemeId,
} from "./theme";

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

type ActivityTab = "explorer" | "search" | "governance" | "settings";

interface OpenTab {
  id: string;
  path: string;
  content: string;
  savedContent: string;
  language: string;
  dirty: boolean;
  pinned: boolean;
}

interface PendingApproval {
  path: string;
  sha256: string;
  ruleIds: string[];
  reason: string;
  timestamp: number;
}

interface Diagnostic {
  id: string;
  path: string;
  layer: "layer-1" | "layer-2" | "io";
  decision: "block" | "require_approval" | "allow";
  ruleIds: string[];
  message: string;
  timestamp: number;
}

type PathPromptState =
  | { kind: "newFile" }
  | { kind: "newFolder" }
  | { kind: "rename"; path: string; nodeType: "file" | "folder" }
  | { kind: "saveAs"; tabId: string };

/* ------------------------------------------------------------------ */
/* Fallback workspace tree                                             */
/*                                                                     */
/* Shown only until `list_workspace_files` resolves (or when the IPC  */
/* transport is unavailable). Real data comes from Scrinium Core.     */
/* ------------------------------------------------------------------ */

const MOCK_FILE_TREE: WorkspaceNode[] = [
  {
    name: ".scrinium",
    path: ".scrinium",
    type: "folder",
    expanded: false,
    children: [
      { name: "audit.log", path: ".scrinium/audit.log", type: "file" },
    ],
  },
  {
    name: "sidecar",
    path: "sidecar",
    type: "folder",
    expanded: false,
    children: [
      {
        name: "anchor-audit",
        path: "sidecar/anchor-audit",
        type: "folder",
        expanded: false,
        children: [
          { name: "src", path: "sidecar/anchor-audit/src", type: "folder", expanded: false, children: [
            { name: "main.rs", path: "sidecar/anchor-audit/src/main.rs", type: "file" },
          ]},
          { name: "Cargo.toml", path: "sidecar/anchor-audit/Cargo.toml", type: "file" },
        ],
      },
    ],
  },
  {
    name: "src",
    path: "src",
    type: "folder",
    expanded: true,
    children: [
      { name: "App.tsx", path: "src/App.tsx", type: "file" },
      { name: "lib", path: "src/lib", type: "folder", expanded: false, children: [
        { name: "ipc.ts", path: "src/lib/ipc.ts", type: "file" },
      ]},
      { name: "components", path: "src/components", type: "folder", expanded: false, children: []},
    ],
  },
  {
    name: "src-tauri",
    path: "src-tauri",
    type: "folder",
    expanded: false,
    children: [
      { name: "src", path: "src-tauri/src", type: "folder", expanded: false, children: [
        { name: "commands.rs", path: "src-tauri/src/commands.rs", type: "file" },
        { name: "policy.rs", path: "src-tauri/src/policy.rs", type: "file" },
        { name: "audit_client.rs", path: "src-tauri/src/audit_client.rs", type: "file" },
      ]},
      { name: "Cargo.toml", path: "src-tauri/Cargo.toml", type: "file" },
      { name: "tauri.conf.json", path: "src-tauri/tauri.conf.json", type: "file" },
    ],
  },
  { name: "anchor.policy.toml", path: "anchor.policy.toml", type: "file" },
  { name: "Cargo.toml", path: "Cargo.toml", type: "file" },
  { name: "README.md", path: "README.md", type: "file" },
];

const LANGUAGE_MAP: Record<string, string> = {
  ".rs": "rust",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".toml": "toml",
  ".json": "json",
  ".md": "markdown",
  ".css": "css",
  ".html": "html",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".sh": "shell",
  ".txt": "plaintext",
};

function inferLanguage(filePath: string): string {
  const ext = filePath.toLowerCase().slice(filePath.lastIndexOf("."));
  return LANGUAGE_MAP[ext] ?? "plaintext";
}

function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, "/").trim().replace(/^\.\//, "");
}

function isPathAffected(
  path: string,
  targetPath: string,
  nodeType: "file" | "folder"
): boolean {
  return (
    path === targetPath ||
    (nodeType === "folder" && path.startsWith(`${targetPath}/`))
  );
}

function rebasePath(
  path: string,
  oldPath: string,
  newPath: string,
  nodeType: "file" | "folder"
): string {
  if (path === oldPath) return newPath;
  if (nodeType === "folder" && path.startsWith(`${oldPath}/`)) {
    return newPath + path.slice(oldPath.length);
  }
  return path;
}

function flattenFiles(nodes: WorkspaceNode[]): WorkspaceNode[] {
  return nodes.flatMap((node) =>
    node.type === "file" ? [node] : flattenFiles(node.children ?? [])
  );
}

function pathPromptMeta(prompt: PathPromptState) {
  switch (prompt.kind) {
    case "newFile":
      return {
        title: "New File",
        help: "Enter a workspace-relative path. Layer-1 and Layer-2 checks run before the file is created.",
        placeholder: "src/new-file.ts",
        confirm: "Create File",
      };
    case "newFolder":
      return {
        title: "New Folder",
        help: "Enter a workspace-relative folder path.",
        placeholder: "src/components",
        confirm: "Create Folder",
      };
    case "rename":
      return {
        title: `Rename ${prompt.nodeType}`,
        help: `Rename "${prompt.path}" to a new workspace-relative path.`,
        placeholder: "new/path",
        confirm: "Rename",
      };
    case "saveAs":
      return {
        title: "Save As",
        help: "Enter the workspace-relative path to write this buffer to. Existing files are overwritten through the governance pipeline.",
        placeholder: "src/example.ts",
        confirm: "Save As",
      };
  }
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/* ------------------------------------------------------------------ */
/* Main App                                                           */
/* ------------------------------------------------------------------ */

export default function App() {
  // UI state
  const [activityTab, setActivityTab] = useState<ActivityTab>("explorer");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [panelTab, setPanelTab] = useState<"problems" | "output" | "governance">(
    "problems"
  );
  const [explorerFilter, setExplorerFilter] = useState("");
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [themeId, setThemeId] = useState<ThemeId>(() => getStoredThemeId());
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteQuery, setCommandPaletteQuery] = useState("");
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState("");
  const [findReplaceOpen, setFindReplaceOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");

  // File & tab state
  const [fileTree, setFileTree] = useState<WorkspaceNode[]>(MOCK_FILE_TREE);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    path: string;
    type: "file" | "folder";
  } | null>(null);
  const [pathPrompt, setPathPrompt] = useState<PathPromptState | null>(null);
  const [pathPromptValue, setPathPromptValue] = useState("");
  const [pathPromptError, setPathPromptError] = useState<string | null>(null);
  const [pathPromptBusy, setPathPromptBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    path: string;
    type: "file" | "folder";
  } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [isRefreshingTree, setIsRefreshingTree] = useState(false);

  // Editor state
  const editorRef = useRef<any>(null);
  const [cursorPos, setCursorPos] = useState({ line: 1, column: 1 });
  const [selectionRange, setSelectionRange] = useState<{
    startLine: number;
    startCol: number;
    endLine: number;
    endCol: number;
  } | null>(null);

  // Governance state
  const [lastVerdict, setLastVerdict] = useState<WriteVerdict | null>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(
    null
  );
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [auditLog, setAuditLog] = useState<
    Array<{
      time: string;
      path: string;
      decision: "allow" | "block" | "require_approval";
      ruleIds: string[];
      layer: string;
      tone: "ok" | "warn" | "error";
    }>
  >([]);

  // Derived
  const theme = useMemo(() => getTheme(themeId), [themeId]);
  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );
  const dirtyPaths = useMemo(
    () => new Set(tabs.filter((t) => t.dirty).map((t) => t.path)),
    [tabs]
  );
  const isDirty = activeTab ? activeTab.dirty : false;

  /* ------------------------------------------------------------------ */
  /* Helpers                                                            */
  /* ------------------------------------------------------------------ */

  const pushAuditLog = useCallback(
    (
      path: string,
      decision: "allow" | "block" | "require_approval",
      ruleIds: string[],
      layer: string,
      tone: "ok" | "warn" | "error"
    ) => {
      const time = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setAuditLog((prev) => [
        { time, path, decision, ruleIds, layer, tone },
        ...prev.slice(0, 49),
      ]);
    },
    []
  );

  const addDiagnostic = useCallback(
    (path: string, verdict: WriteVerdict) => {
      const id = `${path}-${Date.now()}`;
      const diag: Diagnostic = {
        id,
        path,
        layer: (verdict.layer as Diagnostic["layer"]) ?? "layer-1",
        decision: (verdict.decision as
          | "block"
          | "require_approval"
          | "allow") ?? "allow",
        ruleIds: verdict.ruleIds ?? [],
        message: verdict.reason ?? "Policy check completed",
        timestamp: Date.now(),
      };
      setDiagnostics((prev) => [diag, ...prev.slice(0, 99)]);
    },
    []
  );

  const removeDiagnostic = useCallback((path: string) => {
    setDiagnostics((prev) => prev.filter((d) => d.path !== path));
  }, []);

  const refreshFileTree = useCallback(async (manual = false): Promise<boolean> => {
    if (manual) setIsRefreshingTree(true);
    try {
      const nodes = await scriniumIpc.listWorkspaceFiles();
      setFileTree(nodes);
      return true;
    } catch {
      return false;
    } finally {
      if (manual) setIsRefreshingTree(false);
    }
  }, []);

  const openFile = useCallback(
    async (relPath: string) => {
      const trimmed = relPath.trim();
      if (!trimmed) return;

      const existing = tabs.find((t) => t.path === trimmed);
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }

      try {
        const content = await scriniumIpc.readWorkspaceFile(trimmed);
        const language = inferLanguage(trimmed);
        const newTab: OpenTab = {
          // Use the workspace-relative path as the stable tab id so opening the
          // same file twice (including StrictMode double effects) cannot duplicate it.
          id: trimmed,
          path: trimmed,
          content,
          savedContent: content,
          language,
          dirty: false,
          pinned: false,
        };
        setTabs((prev) =>
          prev.some((t) => t.path === trimmed) ? prev : [...prev, newTab]
        );
        setActiveTabId(newTab.id);
      } catch {
        setAuditLog((prev) => [
          {
            time: new Date().toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
            }),
            path: trimmed,
            decision: "block",
            ruleIds: [],
            layer: "layer-1",
            tone: "error",
          },
          ...prev.slice(0, 49),
        ]);
      }
    },
    [tabs]
  );

  const closeTab = useCallback(
    (tabId: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      setTabs((prev) => {
        const next = prev.filter((t) => t.id !== tabId);
        if (activeTabId === tabId) {
          const fallback = next[next.length - 1]?.id ?? null;
          setActiveTabId(fallback);
        }
        return next;
      });
    },
    [activeTabId]
  );

  const updateActiveContent = useCallback(
    (next: string) => {
      if (!activeTabId) return;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === activeTabId
            ? { ...t, content: next, dirty: next !== t.savedContent }
            : t
        )
      );
      if (pendingApproval && pendingApproval.path === activeTab?.path) {
        setPendingApproval(null);
      }
    },
    [activeTabId, activeTab?.path, pendingApproval]
  );

  const saveTab = useCallback(
    async (
      tab: OpenTab,
      targetPath: string,
      opts?: { approveOverride?: boolean; createOnly?: boolean }
    ): Promise<WriteVerdict | null> => {
      const path = normalizeRelPath(targetPath);
      const approveOverride = opts?.approveOverride ?? false;
      const approval: WriteApproval | undefined =
        approveOverride &&
        pendingApproval &&
        normalizeRelPath(pendingApproval.path) === path
          ? {
              relPath: path,
              acknowledgeRuleIds: pendingApproval.ruleIds,
              contentSha256: pendingApproval.sha256,
            }
          : undefined;

      const options: WriteWorkspaceOptions | undefined =
        approval || opts?.createOnly
          ? {
              ...(approval ? { approval } : {}),
              ...(opts?.createOnly ? { createOnly: true } : {}),
            }
          : undefined;

      try {
        const verdict = await scriniumIpc.writeWorkspaceFile(
          path,
          tab.content,
          options
        );
        setLastVerdict(verdict);

        if (verdict.allowed) {
          setPendingApproval(null);
          removeDiagnostic(path);
          setTabs((prev) =>
            prev.map((t) =>
              t.id === tab.id
                ? {
                    ...t,
                    id: path,
                    path,
                    language: inferLanguage(path),
                    savedContent: tab.content,
                    dirty: t.content !== tab.content,
                  }
                : t
            )
          );
          setActiveTabId((current) => (current === tab.id ? path : current));
          void refreshFileTree(false);
          pushAuditLog(
            path,
            "allow",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            verdict.warning ? "warn" : "ok"
          );
          return verdict;
        }

        addDiagnostic(path, verdict);

        if (verdict.decision === "require_approval") {
          const sha256 = await sha256Hex(tab.content);
          setPendingApproval({
            path,
            sha256,
            ruleIds: verdict.ruleIds ?? [],
            reason: verdict.reason ?? "Requires approval by anchor-audit",
            timestamp: Date.now(),
          });
          setActivityTab("governance");
          pushAuditLog(
            path,
            "require_approval",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-2",
            "warn"
          );
          return verdict;
        }

        setPendingApproval(null);
        pushAuditLog(
          path,
          "block",
          verdict.ruleIds ?? [],
          verdict.layer ?? "layer-1",
          "error"
        );
        return verdict;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const ioVerdict: WriteVerdict = {
          allowed: false,
          reason: message,
          layer: "io",
          decision: "block",
          ruleIds: [],
        };
        setLastVerdict(ioVerdict);
        addDiagnostic(path, ioVerdict);
        setPendingApproval(null);
        pushAuditLog(path, "block", [], "io", "error");
        return null;
      }
    },
    [
      pendingApproval,
      removeDiagnostic,
      addDiagnostic,
      pushAuditLog,
      refreshFileTree,
    ]
  );

  const saveFile = useCallback(
    async (approveOverride = false) => {
      if (!activeTab) return;
      await saveTab(activeTab, activeTab.path, { approveOverride });
    },
    [activeTab, saveTab]
  );

  const beginNewFile = useCallback((baseDir = "") => {
    const prefix = baseDir ? `${baseDir.replace(/\/+$/, "")}/` : "";
    setPathPrompt({ kind: "newFile" });
    setPathPromptValue(prefix);
    setPathPromptError(null);
  }, []);

  const beginNewFolder = useCallback((baseDir = "") => {
    const prefix = baseDir ? `${baseDir.replace(/\/+$/, "")}/` : "";
    setPathPrompt({ kind: "newFolder" });
    setPathPromptValue(prefix);
    setPathPromptError(null);
  }, []);

  const beginRename = useCallback(
    (path: string, nodeType: "file" | "folder") => {
      setPathPrompt({ kind: "rename", path, nodeType });
      setPathPromptValue(path);
      setPathPromptError(null);
    },
    []
  );

  const beginSaveAs = useCallback(() => {
    if (!activeTab) return;
    setPathPrompt({ kind: "saveAs", tabId: activeTab.id });
    setPathPromptValue(activeTab.path);
    setPathPromptError(null);
  }, [activeTab]);

  async function handlePathPromptSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!pathPrompt || pathPromptBusy) return;

    const target = normalizeRelPath(pathPromptValue);
    if (!target) {
      setPathPromptError("Enter a workspace-relative path.");
      return;
    }

    setPathPromptError(null);
    setPathPromptBusy(true);

    try {
      if (pathPrompt.kind === "newFile") {
        const existingTab = tabs.find((t) => t.path === target);
        if (existingTab) {
          setPathPrompt(null);
          setActiveTabId(existingTab.id);
          return;
        }
        if (flattenFiles(fileTree).some((file) => file.path === target)) {
          setPathPrompt(null);
          void openFile(target);
          return;
        }

        const verdict = await scriniumIpc.writeWorkspaceFile(target, "", {
          createOnly: true,
        });
        setLastVerdict(verdict);

        if (verdict.allowed) {
          removeDiagnostic(target);
          pushAuditLog(
            target,
            "allow",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            verdict.warning ? "warn" : "ok"
          );
          await refreshFileTree(false);
          setPathPrompt(null);
          void openFile(target);
          return;
        }

        addDiagnostic(target, verdict);
        if (verdict.decision === "require_approval") {
          const sha256 = await sha256Hex("");
          const newTab: OpenTab = {
            id: target,
            path: target,
            content: "",
            savedContent: "",
            language: inferLanguage(target),
            dirty: true,
            pinned: false,
          };
          setTabs((prev) =>
            prev.some((t) => t.path === target) ? prev : [...prev, newTab]
          );
          setActiveTabId(target);
          setPendingApproval({
            path: target,
            sha256,
            ruleIds: verdict.ruleIds ?? [],
            reason: verdict.reason ?? "Requires approval by anchor-audit",
            timestamp: Date.now(),
          });
          setActivityTab("governance");
          pushAuditLog(
            target,
            "require_approval",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-2",
            "warn"
          );
        } else {
          setPendingApproval(null);
          pushAuditLog(
            target,
            "block",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            "error"
          );
        }
        setPathPrompt(null);
        return;
      }

      if (pathPrompt.kind === "newFolder") {
        const verdict = await scriniumIpc.createWorkspaceFolder(target);
        setLastVerdict(verdict);
        if (verdict.allowed) {
          await refreshFileTree(false);
          pushAuditLog(
            target,
            "allow",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            "ok"
          );
        } else {
          addDiagnostic(target, verdict);
          pushAuditLog(
            target,
            "block",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            "error"
          );
        }
        setPathPrompt(null);
        return;
      }

      if (pathPrompt.kind === "rename") {
        const { path: oldPath, nodeType } = pathPrompt;
        if (target === oldPath) {
          setPathPrompt(null);
          return;
        }

        const verdict = await scriniumIpc.renameWorkspaceEntry(oldPath, target);
        setLastVerdict(verdict);

        if (verdict.allowed) {
          const affectedActivePath = activeTab
            ? rebasePath(activeTab.path, oldPath, target, nodeType)
            : null;
          const activeWasAffected = activeTab
            ? isPathAffected(activeTab.path, oldPath, nodeType)
            : false;

          setTabs((prev) =>
            prev.map((t) => {
              if (!isPathAffected(t.path, oldPath, nodeType)) return t;
              const nextPath = rebasePath(t.path, oldPath, target, nodeType);
              return {
                ...t,
                id: nextPath,
                path: nextPath,
                language: inferLanguage(nextPath),
              };
            })
          );
          if (activeWasAffected && affectedActivePath) {
            setActiveTabId(affectedActivePath);
          }
          setPendingApproval((prev) =>
            prev && isPathAffected(prev.path, oldPath, nodeType) ? null : prev
          );
          removeDiagnostic(oldPath);
          await refreshFileTree(false);
          pushAuditLog(
            `${oldPath} → ${target}`,
            "allow",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            "ok"
          );
        } else {
          addDiagnostic(oldPath, verdict);
          pushAuditLog(
            oldPath,
            "block",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            "error"
          );
        }
        setPathPrompt(null);
        return;
      }

      if (pathPrompt.kind === "saveAs") {
        const tab = tabs.find((t) => t.id === pathPrompt.tabId);
        if (!tab) {
          setPathPrompt(null);
          return;
        }
        if (target === tab.path) {
          setPathPrompt(null);
          await saveTab(tab, tab.path);
          return;
        }
        if (tabs.some((t) => t.id !== tab.id && t.path === target)) {
          setPathPromptError("Another tab is already open for that path.");
          return;
        }

        const rebound: OpenTab = {
          ...tab,
          id: target,
          path: target,
          language: inferLanguage(target),
          dirty: true,
        };
        setPendingApproval(null);
        setTabs((prev) =>
          prev.map((t) => (t.id === tab.id ? rebound : t))
        );
        setActiveTabId(target);
        setPathPrompt(null);
        await saveTab(rebound, target);
        return;
      }
    } catch (err) {
      setPathPromptError(err instanceof Error ? err.message : String(err));
    } finally {
      setPathPromptBusy(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleteBusy) return;

    const { path: targetPath, type } = deleteTarget;
    setDeleteError(null);
    setDeleteBusy(true);

    try {
      const verdict = await scriniumIpc.deleteWorkspaceEntry(targetPath);
      setLastVerdict(verdict);

      if (verdict.allowed) {
        const wasActiveRemoved = activeTab
          ? isPathAffected(activeTab.path, targetPath, type)
          : false;
        const remainingTabs = tabs.filter(
          (t) => !isPathAffected(t.path, targetPath, type)
        );
        setTabs(remainingTabs);
        if (wasActiveRemoved) {
          setActiveTabId(remainingTabs[remainingTabs.length - 1]?.id ?? null);
        }
        setPendingApproval((prev) =>
          prev && isPathAffected(prev.path, targetPath, type) ? null : prev
        );
        setDiagnostics((prev) =>
          prev.filter((d) => !isPathAffected(d.path, targetPath, type))
        );
        await refreshFileTree(false);
        pushAuditLog(
          targetPath,
          "allow",
          verdict.ruleIds ?? [],
          verdict.layer ?? "layer-1",
          "ok"
        );
      } else {
        addDiagnostic(targetPath, verdict);
        pushAuditLog(
          targetPath,
          "block",
          verdict.ruleIds ?? [],
          verdict.layer ?? "layer-1",
          "error"
        );
      }
      setDeleteTarget(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleteBusy(false);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Lifecycle                                                          */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    applyThemeToDocument(theme);
    saveThemeId(theme.id);
  }, [theme]);

  const handleEditorBeforeMount = useCallback((monaco: Monaco) => {
    defineScriniumMonacoThemes(monaco);
  }, []);

  useEffect(() => {
    let cancelled = false;
    scriniumIpc
      .listWorkspaceFiles()
      .then((nodes) => {
        if (cancelled) return;
        setFileTree(nodes);
        // Boot tab: open the policy file only when this workspace has one.
        if (flattenFiles(nodes).some((file) => file.path === "anchor.policy.toml")) {
          void openFile("anchor.policy.toml");
        }
      })
      .catch(() => {
        // Keep the built-in fallback tree if listing is unavailable.
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Modal dialogs trap shortcuts; Escape dismisses them.
      if (pathPrompt || deleteTarget) {
        if (e.key === "Escape") {
          if (pathPrompt && !pathPromptBusy) {
            setPathPrompt(null);
            setPathPromptError(null);
          }
          if (deleteTarget && !deleteBusy) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }
        return;
      }
      // New file
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        beginNewFile();
        return;
      }
      // Command palette
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "p"
      ) {
        e.preventDefault();
        setCommandPaletteOpen(!commandPaletteOpen);
        setCommandPaletteQuery("");
        return;
      }
      // Quick open
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setQuickOpenOpen(!quickOpenOpen);
        setQuickOpenQuery("");
        return;
      }
      // Save As
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "s"
      ) {
        e.preventDefault();
        beginSaveAs();
        return;
      }
      // Save
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveFile(false);
        return;
      }
      // Find
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindReplaceOpen(!findReplaceOpen);
        return;
      }
      // Toggle sidebar
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((collapsed) => !collapsed);
        return;
      }
      if (e.key === "Escape") {
        setCommandPaletteOpen(false);
        setQuickOpenOpen(false);
        setFindReplaceOpen(false);
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    commandPaletteOpen,
    quickOpenOpen,
    findReplaceOpen,
    saveFile,
    beginNewFile,
    beginSaveAs,
    pathPrompt,
    pathPromptBusy,
    deleteTarget,
    deleteBusy,
  ]);

  useEffect(() => {
    if (!isResizingSidebar) return;
    const onMove = (e: MouseEvent) => {
      // 46px activity bar + sidebar width; clamp to a sensible range.
      setSidebarWidth(Math.min(560, Math.max(180, e.clientX - 46)));
    };
    const onUp = () => setIsResizingSidebar(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [isResizingSidebar]);

  /* ------------------------------------------------------------------ */
  /* Render                                                             */
  /* ------------------------------------------------------------------ */

  const layerBadge =
    lastVerdict?.decision === "require_approval"
      ? {
          label: "L2 APPROVAL",
          bg: "var(--ide-warn-bg)",
          fg: "var(--ide-warn)",
          border: "var(--ide-warn-border)",
        }
      : lastVerdict && !lastVerdict.allowed
        ? {
            label: "BLOCKED",
            bg: "var(--ide-danger-bg)",
            fg: "var(--ide-danger)",
            border: "var(--ide-danger-border)",
          }
        : {
            label: "L2 OK",
            bg: "var(--ide-ok-bg)",
            fg: "var(--ide-ok)",
            border: "var(--ide-ok-border)",
          };

  const promptMeta = pathPrompt ? pathPromptMeta(pathPrompt) : null;

  return (
    <div style={styles.shell}>
      <div style={styles.bodyRow}>
      {/* ===================== Activity Bar ===================== */}
      <aside style={styles.activityBar}>
        {(
          [
            { id: "explorer", icon: "◫", label: "Explorer" },
            { id: "search", icon: "⌕", label: "Search" },
            { id: "governance", icon: "⛨", label: "Governance" },
            { id: "settings", icon: "⚙", label: "Settings" },
          ] as Array<{ id: ActivityTab; icon: string; label: string }>
        ).map((item) => {
          const active = activityTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              title={item.label}
              aria-pressed={active}
              onClick={() => {
                if (activityTab === item.id) {
                  setSidebarCollapsed((collapsed) => !collapsed);
                } else {
                  setActivityTab(item.id);
                  setSidebarCollapsed(false);
                }
              }}
              style={{
                ...styles.activityItem,
                color: active ? "var(--ide-accent)" : "var(--ide-muted)",
                background: active ? "var(--ide-side)" : "transparent",
                borderRight: active
                  ? "2px solid var(--ide-accent)"
                  : "2px solid transparent",
              }}
            >
              <span style={{ fontSize: 18 }}>{item.icon}</span>
              {activityTab === item.id && (
                <span style={styles.activityLabel}>{item.label}</span>
              )}
            </button>
          );
        })}
      </aside>

      {/* ===================== Sidebar ===================== */}
      {!sidebarCollapsed && (
      <aside
        style={{
          ...styles.sidebar,
          width: sidebarWidth,
          display: isResizingSidebar ? "flex" : "flex",
          transition: isResizingSidebar ? "none" : "width 0.2s",
        }}
      >
        <div style={styles.sidebarHeader}>
          {activityTab === "explorer" && "EXPLORER"}
          {activityTab === "search" && "SEARCH"}
          {activityTab === "governance" && "GOVERNANCE"}
          {activityTab === "settings" && "SETTINGS"}
          <div
            style={styles.sidebarResizeHandle}
            onMouseDown={(e) => {
              e.preventDefault();
              setIsResizingSidebar(true);
            }}
          />
        </div>

        {activityTab === "explorer" && (
          <div style={styles.sidebarBody}>
            <div style={styles.explorerHeader}>
              <button
                type="button"
                onClick={() => beginNewFile()}
                title="New File (Ctrl+N)"
                style={styles.iconButton}
              >
                +
              </button>
              <button
                type="button"
                onClick={() => beginNewFolder()}
                title="New Folder"
                style={styles.iconButton}
              >
                ⊞
              </button>
              <input
                type="text"
                value={explorerFilter}
                onChange={(e) => setExplorerFilter(e.target.value)}
                placeholder="Search files"
                style={styles.explorerSearch}
              />
              <button
                type="button"
                onClick={() => void refreshFileTree(true)}
                disabled={isRefreshingTree}
                title="Refresh Explorer"
                style={{
                  ...styles.iconButton,
                  opacity: isRefreshingTree ? 0.55 : 1,
                  cursor: isRefreshingTree ? "default" : "pointer",
                }}
              >
                ↻
              </button>
            </div>
            {explorerFilter.trim() ? (
              <div style={styles.fileTree}>
                {flattenFiles(fileTree)
                  .filter((file) =>
                    file.path
                      .toLowerCase()
                      .includes(explorerFilter.trim().toLowerCase())
                  )
                  .map((file) => (
                    <button
                      key={file.path}
                      type="button"
                      onClick={() => void openFile(file.path)}
                      style={styles.searchResultItem}
                    >
                      {file.path}
                    </button>
                  ))}
              </div>
            ) : (
              <YggdrasilExplorer
                nodes={fileTree}
                activePath={activeTab?.path ?? null}
                dirtyPaths={dirtyPaths}
                onOpen={(path) => void openFile(path)}
                onContextMenu={(event, node) => {
                  event.preventDefault();
                  setContextMenu({
                    x: event.clientX,
                    y: event.clientY,
                    path: node.path,
                    type: node.type,
                  });
                }}
              />
            )}
          </div>
        )}

        {activityTab === "search" && (
          <div style={styles.sidebarBody}>
            <input
              value={commandPaletteQuery}
              onChange={(e) => setCommandPaletteQuery(e.target.value)}
              placeholder="Search in files..."
              style={styles.searchInput}
            />
            <div style={styles.searchResults}>
              {flattenFiles(fileTree)
                .filter((f) =>
                  f.name.toLowerCase().includes(commandPaletteQuery.toLowerCase())
                )
                .map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => void openFile(file.path)}
                    style={styles.searchResultItem}
                  >
                    {file.path}
                  </button>
                ))}
            </div>
          </div>
        )}

        {activityTab === "governance" && (
          <div style={styles.sidebarBody}>
            <div style={styles.ruleCard}>
              <div style={styles.ruleTitle}>Layer-1 (Rust Hard Guards)</div>
              <div style={styles.ruleMeta}>
                .env patterns · max_delete_ratio · root containment
              </div>
            </div>
            <div style={styles.ruleCard}>
              <div style={styles.ruleTitle}>Layer-2 (anchor-audit)</div>
              <div style={styles.ruleMeta}>
                AUDIT-001 block · AUDIT-014/020/021 approval
              </div>
            </div>

            {pendingApproval && (
              <div style={styles.approvalCard}>
                <div style={{ fontWeight: 700, color: "var(--ide-warn)", fontSize: 11 }}>
                  APPROVAL REQUIRED
                </div>
                <div style={{ fontSize: 11, color: "var(--ide-text)", marginTop: 4 }}>
                  {pendingApproval.path}
                </div>
                <div style={{ fontSize: 11, color: "var(--ide-muted)", marginTop: 2 }}>
                  [{pendingApproval.ruleIds.join(", ")}]
                  {pendingApproval.reason}
                </div>
                <button
                  type="button"
                  onClick={() => void saveFile(true)}
                  style={styles.btnApprove}
                >
                  Approve & Write
                </button>
                <button
                  type="button"
                  onClick={() => setPendingApproval(null)}
                  style={styles.btnReject}
                >
                  Cancel
                </button>
              </div>
            )}

            <div style={{ marginTop: 12, fontSize: 10, color: "var(--ide-muted)", letterSpacing: "0.08em" }}>
              RECENT VERDICTS
            </div>
            <div style={styles.verdictsList}>
              {auditLog.length === 0 ? (
                <span style={{ fontSize: 11, color: "var(--ide-faint)" }}>
                  No writes yet.
                </span>
              ) : (
                auditLog.map((entry, idx) => (
                  <div key={idx} style={styles.verdictRow}>
                    <span style={{ color: "var(--ide-faint)", fontSize: 10 }}>
                      {entry.time}
                    </span>{" "}
                    <span
                      style={{
                        fontSize: 10,
                        color:
                          entry.tone === "error"
                            ? "var(--ide-danger)"
                            : entry.tone === "warn"
                              ? "var(--ide-warn)"
                              : "var(--ide-ok)",
                        fontWeight: 600,
                        textTransform: "uppercase",
                        letterSpacing: "0.04em",
                      }}
                    >
                      {entry.decision}
                    </span>
                    <span
                      style={{ fontSize: 10, color: "var(--ide-muted)", marginLeft: 6 }}
                    >
                      {entry.path}
                    </span>
                    {entry.ruleIds.length > 0 && (
                      <span
                        style={{
                          fontSize: 9,
                          color: "var(--ide-muted)",
                          marginLeft: 6,
                          background: "var(--ide-side-active)",
                          padding: "1px 4px",
                          borderRadius: 3,
                        }}
                      >
                        [{entry.ruleIds.join(", ")}]
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {activityTab === "settings" && (
          <div style={styles.sidebarBody}>
            <div style={styles.settingsSection}>
              <div style={styles.settingsTitle}>Scrinium Policy</div>
              <div style={styles.settingsDesc}>
                anchor.policy.toml governs Layer-1 and Layer-2 write guards.
              </div>
              <button
                type="button"
                onClick={() => void openFile("anchor.policy.toml")}
                style={styles.btnPrimary}
              >
                Open anchor.policy.toml
              </button>
            </div>

            <div style={styles.settingsDivider} />

            <div style={styles.settingsSection}>
              <div style={styles.settingsTitle}>Appearance</div>
              <div style={styles.settingsDesc}>
                Pick a palette for the IDE chrome, editor, and governance
                surfaces.
              </div>
              <div style={styles.themeGrid}>
                {THEMES.map((t) => {
                  const selected = t.id === themeId;
                  const palette = t.palette;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className="scrinium-theme-card"
                      aria-pressed={selected}
                      onClick={() => setThemeId(t.id)}
                      style={{
                        ...styles.themeCard,
                        borderColor: selected
                          ? "var(--ide-accent)"
                          : "var(--ide-border)",
                        boxShadow: selected
                          ? "0 0 0 1px var(--ide-accent)"
                          : "none",
                      }}
                    >
                      <span style={styles.themeSwatch} aria-hidden="true">
                        <span
                          style={{
                            ...styles.themeSwatchBar,
                            background: palette.bar,
                          }}
                        />
                        <span
                          style={{
                            ...styles.themeSwatchBody,
                            background: palette.bg,
                          }}
                        >
                          <span
                            style={{
                              ...styles.themeSwatchSide,
                              background: palette.side,
                            }}
                          />
                          <span
                            style={{
                              ...styles.themeSwatchAccent,
                              background: palette.accent,
                            }}
                          />
                          <span
                            style={{
                              ...styles.themeSwatchText,
                              background: palette.text,
                            }}
                          />
                        </span>
                      </span>
                      <span style={styles.themeCardMeta}>
                        <span style={styles.themeCardName}>{t.name}</span>
                        <span style={styles.themeCardSub}>{t.subtitle}</span>
                      </span>
                      {selected && <span style={styles.themeCheck}>✓</span>}
                    </button>
                  );
                })}
              </div>
              <div style={styles.settingsFoot}>
                Saved to this device. Editor theme: {monacoThemeName(theme.id)}
              </div>
            </div>
          </div>
        )}
      </aside>
      )}

      {/* ===================== Main Workbench ===================== */}
      <div style={styles.workbench}>
        {/* Editor Area */}
        <main style={styles.editorArea}>
          {/* Tab Strip */}
          <div style={styles.tabStrip}>
            <span style={styles.brandMark} title={`${theme.name} theme`}>
              SCRINIUM
            </span>
            {tabs.map((tab) => {
              const active = tab.id === activeTabId;
              return (
                <div
                  key={tab.id}
                  className="scrinium-tab"
                  style={{
                    ...styles.tab,
                    background: active ? "var(--ide-bg)" : "transparent",
                    color: active ? "var(--ide-text)" : "var(--ide-muted)",
                    borderTopColor: active
                      ? "var(--ide-accent)"
                      : "transparent",
                    opacity: tab.pinned ? 1 : 0.95,
                  }}
                  onClick={() => setActiveTabId(tab.id)}
                >
                  <span title={tab.path}>
                    {tab.path.split("/").pop()}
                    {tab.dirty ? " •" : ""}
                    {tab.pinned ? " 📌" : ""}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => closeTab(tab.id, e)}
                    style={styles.tabClose}
                    title="Close"
                  >
                    ×
                  </button>
                </div>
              );
            })}
            <div style={{ flex: 1 }} />
            <span
              style={{
                ...styles.topBadge,
                background: layerBadge.bg,
                color: layerBadge.fg,
                borderColor: layerBadge.border,
              }}
            >
              {layerBadge.label}
            </span>
            <button
              type="button"
              onClick={() => beginNewFile()}
              style={styles.newTabBtn}
              title="New File (Ctrl+N)"
            >
              +
            </button>
          </div>

          {/* Editor Mount */}
          <div style={styles.editorMount}>
            {activeTab ? (
              <Editor
                height="100%"
                beforeMount={handleEditorBeforeMount}
                theme={monacoThemeName(theme.id)}
                language={activeTab.language}
                value={activeTab.content}
                onChange={(val) => updateActiveContent(val ?? "")}
                onMount={(editor) => {
                  editorRef.current = editor;
                  editor.onDidChangeCursorPosition((e) => {
                    setCursorPos({
                      line: e.position.lineNumber,
                      column: e.position.column,
                    });
                  });
                  editor.onDidChangeCursorSelection((e) => {
                    const sel = e.selection;
                    setSelectionRange({
                      startLine: sel.startLineNumber,
                      startCol: sel.startColumn,
                      endLine: sel.endLineNumber,
                      endCol: sel.endColumn,
                    });
                  });
                }}
                options={{
                  fontSize: 13,
                  lineHeight: 21,
                  minimap: { enabled: true },
                  scrollBeyondLastLine: false,
                  automaticLayout: true,
                  padding: { top: 10 },
                  fontFamily:
                    "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
                  fontLigatures: true,
                  wordWrap: "on",
                  renderWhitespace: "boundary",
                }}
              />
            ) : (
              <div style={styles.emptyState}>
                <span style={{ fontSize: 24, color: "var(--ide-border-strong)" }}>▢</span>
                <p style={{ color: "var(--ide-muted)", marginTop: 8 }}>
                  Open a file from the Explorer or press Ctrl+P
                </p>
              </div>
            )}
          </div>

          {/* Scoped approval card pinned under the editor (concept `.card`) */}
          {pendingApproval && (
            <div style={styles.approvalBanner}>
              <p style={styles.approvalBannerText}>
                <b style={{ color: "var(--ide-warn)" }}>
                  {pendingApproval.ruleIds.length > 0
                    ? pendingApproval.ruleIds.join(", ")
                    : "APPROVAL"}
                </b>{" "}
                — {pendingApproval.path} requires scoped approval.
                {pendingApproval.reason ? ` ${pendingApproval.reason}` : ""}
              </p>
              <button
                type="button"
                onClick={() => void saveFile(true)}
                style={styles.btnApproveInline}
              >
                Approve &amp; Write
              </button>
              <button
                type="button"
                onClick={() => setPendingApproval(null)}
                style={styles.btnGhostSmall}
              >
                Dismiss
              </button>
            </div>
          )}
        </main>

        {/* Find/Replace Overlay */}
        {findReplaceOpen && (
          <div style={styles.findReplaceOverlay}>
            <div style={styles.findReplacePanel}>
              <div style={styles.findReplaceRow}>
                <input
                  value={findQuery}
                  onChange={(e) => setFindQuery(e.target.value)}
                  placeholder="Find"
                  style={styles.findInput}
                />
                <button
                  type="button"
                  onClick={() => setFindReplaceOpen(false)}
                  style={styles.closeBtn}
                >
                  ✕
                </button>
              </div>
              <div style={styles.findReplaceRow}>
                <input
                  value={replaceQuery}
                  onChange={(e) => setReplaceQuery(e.target.value)}
                  placeholder="Replace"
                  style={styles.findInput}
                />
              </div>
              <div style={styles.findReplaceActions}>
                <button type="button" style={styles.btnGhostSmall}>
                  Replace
                </button>
                <button type="button" style={styles.btnGhostSmall}>
                  Replace All
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      </div>

      {/* ===================== Panel (Bottom) ===================== */}
      <section style={styles.panel}>
        <div style={styles.panelHeader}>
          <span onClick={() => setPanelTab("problems")} style={panelTabStyle(panelTab === "problems")}>
            PROBLEMS
          </span>
          <span onClick={() => setPanelTab("output")} style={panelTabStyle(panelTab === "output")}>
            OUTPUT
          </span>
          <span onClick={() => setPanelTab("governance")} style={panelTabStyle(panelTab === "governance")}>
            GOVERNANCE LOG
          </span>
        </div>
        <div style={styles.panelBody}>
          {panelTab === "problems" && (
            <div style={styles.problemsList}>
              <div style={styles.problemsHeader}>
                <span>File</span>
                <span style={{ marginLeft: "auto" }}>Layer · Decision · Rule</span>
              </div>
              {diagnostics.length === 0 ? (
                <div style={styles.problemEmpty}>
                  No problems. Scrinium governance is clean.
                </div>
              ) : (
                diagnostics.map((d) => (
                  <div key={d.id} style={styles.problemRow}>
                    <span style={{ fontSize: 11, color: "var(--ide-muted)" }}>{d.path}</span>
                    <span style={{ marginLeft: "auto", fontSize: 10 }}>
                      {d.layer} · {d.decision.toUpperCase()} ·
                      {d.ruleIds.join(", ")}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}

          {panelTab === "output" && (
            <div style={styles.problemsList}>
              <div style={styles.problemEmpty}>
                {lastVerdict
                  ? `Last verdict: ${lastVerdict.decision ?? "allow"} (${
                      lastVerdict.layer ?? "layer-1"
                    })${lastVerdict.ruleIds?.length ? ` · ${lastVerdict.ruleIds.join(", ")}` : ""}${
                      lastVerdict.warning ? ` · ${lastVerdict.warning}` : ""
                    }`
                  : "No output yet. Writes and sidecar checks appear here."}
              </div>
            </div>
          )}

          {panelTab === "governance" && (
            <div style={styles.problemsList}>
              {auditLog.length === 0 ? (
                <div style={styles.problemEmpty}>No governance events yet.</div>
              ) : (
                auditLog.map((entry, idx) => (
                  <div key={idx} style={styles.problemRow}>
                    <span style={{ color: "var(--ide-faint)", fontSize: 10 }}>{entry.time}</span>
                    <span style={{ marginLeft: 8, fontSize: 11, color: "var(--ide-muted)" }}>
                      {entry.path}
                    </span>
                    <span style={{ marginLeft: "auto", fontSize: 10 }}>
                      {entry.layer} · {entry.decision.toUpperCase()} ·{" "}
                      {entry.ruleIds.join(", ")}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </section>

      {/* ===================== Status Bar ===================== */}
      <footer style={styles.statusBar}>
        <div style={styles.statusLeft}>
          <span style={styles.statusItem}>
            {activeTab?.language ?? "plaintext"}
          </span>
          <span style={styles.statusItem}>
            Ln {cursorPos.line}, Col {cursorPos.column}
          </span>
          {selectionRange &&
            (selectionRange.startLine !== selectionRange.endLine ||
              selectionRange.startCol !== selectionRange.endCol) && (
              <span style={styles.statusItem}>
                Sel {selectionRange.startLine}:{selectionRange.startCol}–
                {selectionRange.endLine}:{selectionRange.endCol}
              </span>
            )}
          <span style={styles.statusItem}>UTF-8</span>
          <span style={styles.statusItem}>Spaces: 2</span>
        </div>
        <div style={styles.statusRight}>
          <span style={{ ...styles.statusItem, opacity: 0.8 }}>
            {lastVerdict
              ? `${lastVerdict.layer ?? "layer-1"} · ${
                  lastVerdict.decision ?? "allow"
                }`
              : "guarded"}
          </span>
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(!commandPaletteOpen)}
            style={styles.statusBtn}
            title="Command Palette (Ctrl+Shift+P)"
          >
            ⌘
          </button>
          <button
            type="button"
            onClick={() => void saveFile(false)}
            disabled={!activeTab || !isDirty}
            style={{
              ...styles.statusSaveBtn,
              background: isDirty
                ? "var(--ide-status-fg)"
                : "var(--ide-status-btn-bg)",
              color: isDirty
                ? "var(--ide-status-bg)"
                : "var(--ide-status-fg)",
              opacity: isDirty ? 1 : activeTab ? 0.75 : 0.45,
            }}
            title="Save (Ctrl+S)"
          >
            {isDirty ? "● Save" : "Saved"}
          </button>
        </div>
      </footer>

      {/* ===================== Command Palette ===================== */}
      {commandPaletteOpen && (
        <div style={styles.commandPaletteBackdrop} onClick={() => setCommandPaletteOpen(false)}>
          <div style={styles.commandPalette}>
            <input
              autoFocus
              value={commandPaletteQuery}
              onChange={(e) => setCommandPaletteQuery(e.target.value)}
              placeholder="Type a command (e.g. 'save', 'open file', 'governance')"
              style={styles.commandPaletteInput}
            />
            <div style={styles.commandPaletteResults}>
              {[
                { label: "Save File", action: () => void saveFile(false), hint: "Ctrl+S" },
                { label: "Save As...", action: beginSaveAs, hint: "Ctrl+Shift+S" },
                { label: "Open File", action: () => setQuickOpenOpen(true), hint: "Ctrl+P" },
                { label: "New File", action: () => beginNewFile(), hint: "Ctrl+N" },
                { label: "New Folder", action: () => beginNewFolder(), hint: "" },
                { label: "Refresh Explorer", action: () => void refreshFileTree(true), hint: "" },
                { label: "Toggle Governance", action: () => setActivityTab("governance"), hint: "" },
                { label: "Toggle Settings", action: () => setActivityTab("settings"), hint: "" },
                { label: "Close Tab", action: () => activeTabId && closeTab(activeTabId), hint: "Ctrl+W" },
                { label: "Find in File", action: () => setFindReplaceOpen(true), hint: "Ctrl+F" },
                { label: "Toggle Sidebar", action: () => setSidebarCollapsed((c) => !c), hint: "Ctrl+B" },
                ...THEMES.map((t) => ({
                  label: `Theme: ${t.name}`,
                  action: () => setThemeId(t.id),
                  hint: t.id === themeId ? "active" : t.appearance,
                })),
              ]
                .filter((c) =>
                  c.label.toLowerCase().includes(commandPaletteQuery.toLowerCase())
                )
                .map((cmd, idx) => (
                  <button
                    key={idx}
                    className="scrinium-palette-item"
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCommandPaletteOpen(false);
                      cmd.action();
                    }}
                    style={styles.commandPaletteItem}
                  >
                    <span style={{ fontWeight: 600 }}>{cmd.label}</span>
                    <span style={{ marginLeft: "auto", fontSize: 10, color: "var(--ide-muted)" }}>
                      {cmd.hint}
                    </span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* ===================== Quick Open ===================== */}
      {quickOpenOpen && (
        <div style={styles.commandPaletteBackdrop} onClick={() => setQuickOpenOpen(false)}>
          <div style={styles.commandPalette}>
            <input
              autoFocus
              value={quickOpenQuery}
              onChange={(e) => setQuickOpenQuery(e.target.value)}
              placeholder="Open file..."
              style={styles.commandPaletteInput}
            />
            <div style={styles.commandPaletteResults}>
              {flattenFiles(fileTree)
                .filter((f) =>
                  f.name.toLowerCase().includes(quickOpenQuery.toLowerCase())
                )
                .map((file) => (
                  <button
                    key={file.path}
                    className="scrinium-palette-item"
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setQuickOpenOpen(false);
                      void openFile(file.path);
                    }}
                    style={styles.commandPaletteItem}
                  >
                    <span>{file.name}</span>
                    <span style={{ marginLeft: "auto", fontSize: 10, color: "var(--ide-muted)" }}>
                      {file.path}
                    </span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* ===================== Context Menu ===================== */}
      {contextMenu && (
        <div
          style={{
            ...styles.contextMenu,
            left: contextMenu.x,
            top: contextMenu.y,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {contextMenu.type === "file" && (
            <>
              <button
                type="button"
                onClick={() => {
                  const path = contextMenu.path;
                  setContextMenu(null);
                  void openFile(path);
                }}
                className="scrinium-context-item"
                style={styles.contextMenuItem}
              >
                Open
              </button>
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  closeTab(contextMenu.path);
                }}
                className="scrinium-context-item"
                style={styles.contextMenuItem}
              >
                Close
              </button>
              {tabs.some((t) => t.path === contextMenu.path) && (
                <button
                  type="button"
                  onClick={() => {
                    const tab = tabs.find((t) => t.path === contextMenu.path);
                    setContextMenu(null);
                    if (tab) {
                      setActiveTabId(tab.id);
                      setPathPrompt({ kind: "saveAs", tabId: tab.id });
                      setPathPromptValue(tab.path);
                      setPathPromptError(null);
                    }
                  }}
                  className="scrinium-context-item"
                  style={styles.contextMenuItem}
                >
                  Save As...
                </button>
              )}
              <hr style={styles.contextMenuSeparator} />
            </>
          )}
          {contextMenu.type === "folder" && (
            <>
              <button
                type="button"
                onClick={() => {
                  const folder = contextMenu.path;
                  setContextMenu(null);
                  beginNewFile(folder);
                }}
                className="scrinium-context-item"
                style={styles.contextMenuItem}
              >
                New File...
              </button>
              <button
                type="button"
                onClick={() => {
                  const folder = contextMenu.path;
                  setContextMenu(null);
                  beginNewFolder(folder);
                }}
                className="scrinium-context-item"
                style={styles.contextMenuItem}
              >
                New Folder...
              </button>
              <hr style={styles.contextMenuSeparator} />
            </>
          )}
          <button
            type="button"
            onClick={() => {
              const { path, type } = contextMenu;
              setContextMenu(null);
              beginRename(path, type);
            }}
            className="scrinium-context-item"
            style={styles.contextMenuItem}
          >
            Rename...
          </button>
          <button
            type="button"
            onClick={() => {
              const { path, type } = contextMenu;
              setContextMenu(null);
              setDeleteError(null);
              setDeleteTarget({ path, type });
            }}
            className="scrinium-context-item"
            style={styles.contextMenuItem}
          >
            Delete
          </button>
          <hr style={styles.contextMenuSeparator} />
          <button
            type="button"
            onClick={() => {
              setContextMenu(null);
              void refreshFileTree(true);
            }}
            className="scrinium-context-item"
            style={styles.contextMenuItem}
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setContextMenu(null)}
            className="scrinium-context-item"
            style={styles.contextMenuItem}
          >
            Cancel
          </button>
        </div>
      )}

      {/* ===================== Path Prompt Dialog ===================== */}
      {pathPrompt && promptMeta && (
        <div
          style={styles.modalBackdrop}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !pathPromptBusy) {
              setPathPrompt(null);
              setPathPromptError(null);
            }
          }}
        >
          <form
            onSubmit={(e) => void handlePathPromptSubmit(e)}
            style={styles.modalPanel}
            role="dialog"
            aria-modal="true"
            aria-label={promptMeta.title}
          >
            <div style={styles.modalTitle}>{promptMeta.title}</div>
            <div style={styles.modalText}>{promptMeta.help}</div>
            <input
              autoFocus
              value={pathPromptValue}
              onChange={(e) => {
                setPathPromptValue(e.target.value);
                if (pathPromptError) setPathPromptError(null);
              }}
              placeholder={promptMeta.placeholder}
              style={styles.modalInput}
              disabled={pathPromptBusy}
            />
            {pathPromptError && (
              <div style={styles.modalError}>{pathPromptError}</div>
            )}
            <div style={styles.modalActions}>
              <button
                type="button"
                onClick={() => {
                  setPathPrompt(null);
                  setPathPromptError(null);
                }}
                disabled={pathPromptBusy}
                style={styles.btnGhostSmall}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={pathPromptBusy}
                style={{
                  ...styles.btnPrimary,
                  opacity: pathPromptBusy ? 0.6 : 1,
                  cursor: pathPromptBusy ? "default" : "pointer",
                }}
              >
                {promptMeta.confirm}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ===================== Delete Confirmation ===================== */}
      {deleteTarget && (
        <div
          style={styles.modalBackdrop}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !deleteBusy) {
              setDeleteTarget(null);
              setDeleteError(null);
            }
          }}
        >
          <div
            style={styles.modalPanel}
            role="dialog"
            aria-modal="true"
            aria-label={`Delete ${deleteTarget.type}`}
          >
            <div style={styles.modalTitle}>
              Delete {deleteTarget.type}
            </div>
            <div style={styles.modalText}>
              Delete{" "}
              <code style={{ fontFamily: "'JetBrains Mono', monospace" }}>
                {deleteTarget.path}
              </code>
              ? This cannot be undone. Layer-1 protected paths and
              delete-ratio limits are enforced by Rust and cannot be
              overridden.
            </div>
            {deleteError && (
              <div style={styles.modalError}>{deleteError}</div>
            )}
            <div style={styles.modalActions}>
              <button
                type="button"
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError(null);
                }}
                disabled={deleteBusy}
                style={styles.btnGhostSmall}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                disabled={deleteBusy}
                style={{
                  ...styles.btnDanger,
                  opacity: deleteBusy ? 0.6 : 1,
                  cursor: deleteBusy ? "default" : "pointer",
                }}
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Styles                                                             */
/* ------------------------------------------------------------------ */

const styles: Record<string, React.CSSProperties> = {
  shell: {
    display: "flex",
    flexDirection: "column",
    height: "100vh",
    width: "100vw",
    background: "var(--ide-bg)",
    color: "var(--ide-text)",
    fontFamily:
      '"Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    overflow: "hidden",
  },
  bodyRow: {
    display: "flex",
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  activityBar: {
    width: 46,
    background: "var(--ide-bar)",
    borderRight: "1px solid var(--ide-border)",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    paddingTop: 12,
    gap: 8,
    flexShrink: 0,
  },
  activityItem: {
    width: 40,
    height: 40,
    border: "none",
    borderRadius: 6,
    cursor: "pointer",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 18,
  },
  activityLabel: {
    fontSize: 8,
    lineHeight: 1.1,
    color: "inherit",
    marginTop: 2,
    maxWidth: 42,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  sidebar: {
    background: "var(--ide-side)",
    borderRight: "1px solid var(--ide-border)",
    display: "flex",
    flexDirection: "column",
    minWidth: 160,
    maxWidth: 560,
    flexShrink: 0,
    position: "relative",
  },
  sidebarHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "8px 12px",
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: "0.08em",
    color: "var(--ide-muted)",
    borderBottom: "1px solid var(--ide-border)",
    background: "var(--ide-side)",
  },
  sidebarResizeHandle: {
    width: 4,
    cursor: "ew-resize",
  },
  sidebarBody: {
    flex: 1,
    overflowY: "auto",
    padding: 8,
  },
  explorerHeader: {
    display: "flex",
    gap: 6,
    marginBottom: 8,
    alignItems: "center",
  },
  iconButton: {
    width: 24,
    height: 24,
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 4,
    background: "var(--ide-bar)",
    color: "var(--ide-muted)",
    fontSize: 12,
    cursor: "pointer",
    display: "grid",
    placeItems: "center",
  },
  explorerSearch: {
    flex: 1,
    height: 24,
    padding: "0 8px",
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-input-border)",
    borderRadius: 4,
    color: "var(--ide-text)",
    fontSize: 11,
    outline: "none",
  },
  fileTree: {
    display: "flex",
    flexDirection: "column",
    gap: 1,
  },
  workbench: {
    display: "flex",
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
    background: "var(--ide-bg)",
  },
  editorArea: {
    position: "relative",
    flex: 1,
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
    background: "var(--ide-bg)",
  },
  tabStrip: {
    height: 34,
    display: "flex",
    alignItems: "stretch",
    background: "var(--ide-bar)",
    borderBottom: "1px solid var(--ide-border)",
    overflowX: "auto",
    padding: "0 4px",
    flexShrink: 0,
  },
  brandMark: {
    display: "flex",
    alignItems: "center",
    padding: "0 12px 0 8px",
    marginRight: 6,
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: "0.18em",
    color: "var(--ide-accent)",
    borderRight: "1px solid var(--ide-border)",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  topBadge: {
    display: "flex",
    alignItems: "center",
    alignSelf: "center",
    fontSize: 9,
    fontWeight: 600,
    letterSpacing: "0.06em",
    padding: "2px 8px",
    margin: "0 4px",
    borderRadius: 3,
    border: "1px solid",
    whiteSpace: "nowrap",
  },
  tab: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "0 10px",
    fontSize: 12,
    borderTop: "2px solid transparent",
    borderRight: "1px solid var(--ide-border)",
    cursor: "pointer",
    whiteSpace: "nowrap",
    transition: "background 0.1s",
  },
  tabClose: {
    border: "none",
    background: "transparent",
    color: "var(--ide-muted)",
    cursor: "pointer",
    padding: 0,
    fontSize: 14,
    lineHeight: 1,
    marginLeft: 4,
  },
  newTabBtn: {
    width: 26,
    height: 26,
    border: "none",
    borderRadius: 4,
    background: "var(--ide-btn-bg)",
    color: "var(--ide-muted)",
    fontSize: 14,
    cursor: "pointer",
    marginLeft: 6,
  },
  editorMount: {
    flex: 1,
    minHeight: 0,
  },
  emptyState: {
    height: "100%",
    display: "grid",
    placeItems: "center",
    color: "var(--ide-faint)",
    fontSize: 13,
    textAlign: "center",
    padding: 24,
  },
  findReplaceOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    pointerEvents: "none",
    zIndex: 50,
  },
  findReplacePanel: {
    position: "absolute",
    top: 40,
    right: 12,
    width: 320,
    background: "var(--ide-side)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 6,
    padding: 10,
    pointerEvents: "auto",
    boxShadow: "var(--ide-shadow)",
  },
  findReplaceRow: {
    display: "flex",
    gap: 6,
    marginBottom: 8,
  },
  findInput: {
    flex: 1,
    height: 24,
    padding: "0 8px",
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-input-border)",
    borderRadius: 4,
    color: "var(--ide-text)",
    fontSize: 11,
    outline: "none",
  },
  findReplaceActions: {
    display: "flex",
    gap: 6,
  },
  closeBtn: {
    width: 24,
    height: 24,
    border: "none",
    background: "transparent",
    color: "var(--ide-muted)",
    cursor: "pointer",
    fontSize: 14,
  },
  btnGhostSmall: {
    height: 22,
    padding: "0 8px",
    background: "var(--ide-btn-bg)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 4,
    color: "var(--ide-text-soft)",
    fontSize: 11,
    cursor: "pointer",
  },
  panel: {
    height: 150,
    borderTop: "1px solid var(--ide-border)",
    background: "var(--ide-side)",
    display: "flex",
    flexDirection: "column",
    flexShrink: 0,
  },
  panelHeader: {
    display: "flex",
    padding: "4px 12px",
    borderBottom: "1px solid var(--ide-border)",
    background: "var(--ide-bar)",
  },
  panelBody: {
    flex: 1,
    overflowY: "auto",
    padding: 8,
  },
  problemsList: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  problemsHeader: {
    display: "flex",
    fontSize: 10,
    color: "var(--ide-muted)",
    marginBottom: 6,
    fontWeight: 600,
  },
  problemRow: {
    display: "flex",
    fontSize: 11,
    padding: "4px 6px",
    borderRadius: 4,
    color: "var(--ide-text-soft)",
    cursor: "pointer",
    transition: "background 0.1s",
  },
  problemEmpty: {
    fontSize: 11,
    color: "var(--ide-muted)",
    padding: 8,
  },
  statusBar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "0 12px",
    height: 24,
    background: "var(--ide-status-bg)",
    color: "var(--ide-status-fg)",
    borderTop: "1px solid var(--ide-status-bg)",
    fontSize: 11,
    flexShrink: 0,
  },
  statusLeft: {
    display: "flex",
    alignItems: "center",
    gap: 16,
  },
  statusRight: {
    display: "flex",
    alignItems: "center",
    gap: 8,
  },
  statusItem: {
    fontSize: 10,
    color: "var(--ide-status-fg)",
    letterSpacing: "0.01em",
    whiteSpace: "nowrap",
  },
  statusBtn: {
    minWidth: 22,
    height: 18,
    padding: "0 5px",
    border: "none",
    borderRadius: 3,
    background: "var(--ide-status-btn-bg)",
    color: "var(--ide-status-fg)",
    fontSize: 12,
    cursor: "pointer",
    display: "grid",
    placeItems: "center",
  },
  statusSaveBtn: {
    height: 18,
    padding: "0 8px",
    border: "none",
    borderRadius: 3,
    fontSize: 10,
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  commandPaletteBackdrop: {
    position: "fixed",
    inset: 0,
    background: "var(--ide-backdrop)",
    zIndex: 100,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backdropFilter: "blur(4px)",
  },
  commandPalette: {
    width: 560,
    maxHeight: 400,
    background: "var(--ide-side)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 8,
    boxShadow: "var(--ide-shadow-strong)",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
  },
  commandPaletteInput: {
    width: "100%",
    height: 36,
    padding: "0 16px",
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-input-border)",
    borderBottom: "1px solid var(--ide-border-strong)",
    borderRadius: 6,
    color: "var(--ide-text-strong)",
    fontSize: 13,
    outline: "none",
    boxSizing: "border-box",
  },
  commandPaletteResults: {
    flex: 1,
    overflowY: "auto",
  },
  commandPaletteItem: {
    width: "100%",
    padding: "8px 16px",
    border: "none",
    background: "transparent",
    color: "var(--ide-text)",
    fontSize: 12,
    textAlign: "left",
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    gap: 10,
    transition: "background 0.1s",
  },
  contextMenu: {
    position: "fixed",
    background: "var(--ide-side)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 6,
    boxShadow: "var(--ide-shadow)",
    zIndex: 100,
    minWidth: 140,
    overflow: "hidden",
  },
  contextMenuItem: {
    width: "100%",
    padding: "8px 12px",
    border: "none",
    background: "transparent",
    color: "var(--ide-text)",
    fontSize: 12,
    textAlign: "left",
    cursor: "pointer",
  },
  contextMenuSeparator: {
    border: "none",
    borderTop: "1px solid var(--ide-border)",
    margin: "4px 0",
  },
  ruleCard: {
    padding: 10,
    borderRadius: 6,
    background: "var(--ide-card-bg)",
    border: "1px solid var(--ide-border)",
    marginBottom: 8,
  },
  ruleTitle: { fontSize: 11, fontWeight: 600, color: "var(--ide-text-soft)" },
  ruleMeta: { fontSize: 9.5, color: "var(--ide-muted)", marginTop: 3 },
  approvalCard: {
    padding: 10,
    borderRadius: 6,
    background: "var(--ide-warn-bg)",
    border: "1px solid var(--ide-warn-border)",
    marginTop: 10,
  },
  approvalBanner: {
    display: "flex",
    alignItems: "center",
    gap: 12,
    margin: "0 16px 12px",
    padding: "10px 14px",
    background: "var(--ide-card-bg)",
    border: "1px solid var(--ide-card-border)",
    borderRadius: 3,
    color: "var(--ide-card-text)",
    flexShrink: 0,
  },
  approvalBannerText: {
    flex: 1,
    margin: 0,
    fontSize: 12,
    lineHeight: 1.45,
    color: "var(--ide-card-text)",
  },
  btnApproveInline: {
    height: 26,
    padding: "0 12px",
    background: "var(--ide-accent)",
    border: "1px solid var(--ide-accent)",
    borderRadius: 3,
    color: "var(--ide-accent-fg)",
    fontWeight: 600,
    fontSize: 11,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  btnApprove: {
    width: "100%",
    height: 26,
    marginTop: 8,
    background: "var(--ide-accent)",
    border: "none",
    borderRadius: 4,
    color: "var(--ide-accent-fg)",
    fontWeight: 700,
    fontSize: 11,
    cursor: "pointer",
  },
  btnReject: {
    width: "100%",
    height: 24,
    marginTop: 6,
    background: "var(--ide-btn-bg)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 4,
    color: "var(--ide-text-soft)",
    fontSize: 11,
    cursor: "pointer",
  },
  verdictsList: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    marginTop: 8,
  },
  verdictRow: {
    fontSize: 10,
    padding: "4px 6px",
    borderRadius: 4,
    cursor: "pointer",
    background: "var(--ide-hover)",
  },
  settingsSection: {
    padding: 12,
  },
  settingsDivider: {
    height: 1,
    background: "var(--ide-border)",
    margin: "2px 12px",
  },
  settingsTitle: {
    fontSize: 12,
    fontWeight: 600,
    color: "var(--ide-text-strong)",
    marginBottom: 4,
  },
  settingsDesc: {
    fontSize: 10,
    lineHeight: 1.45,
    color: "var(--ide-muted)",
    marginBottom: 10,
  },
  themeGrid: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
  },
  themeCard: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    width: "100%",
    padding: "7px 8px",
    background: "var(--ide-card-bg)",
    border: "1px solid var(--ide-border)",
    borderRadius: 5,
    cursor: "pointer",
    textAlign: "left",
    transition: "border-color 0.12s, box-shadow 0.12s",
  },
  themeSwatch: {
    width: 48,
    height: 32,
    borderRadius: 3,
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    flexShrink: 0,
    border: "1px solid rgba(128,128,128,0.35)",
  },
  themeSwatchBar: {
    height: 8,
    width: "100%",
    display: "block",
  },
  themeSwatchBody: {
    flex: 1,
    display: "flex",
    position: "relative",
  },
  themeSwatchSide: {
    width: 14,
    height: "100%",
    display: "block",
  },
  themeSwatchAccent: {
    position: "absolute",
    left: 18,
    top: 5,
    width: 14,
    height: 4,
    borderRadius: 1,
  },
  themeSwatchText: {
    position: "absolute",
    left: 18,
    top: 12,
    width: 22,
    height: 3,
    borderRadius: 1,
    opacity: 0.55,
  },
  themeCardMeta: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    minWidth: 0,
    flex: 1,
  },
  themeCardName: {
    fontSize: 11,
    fontWeight: 600,
    color: "var(--ide-text-strong)",
  },
  themeCardSub: {
    fontSize: 9.5,
    color: "var(--ide-muted)",
  },
  themeCheck: {
    fontSize: 12,
    fontWeight: 700,
    color: "var(--ide-accent)",
  },
  settingsFoot: {
    marginTop: 8,
    fontSize: 9,
    color: "var(--ide-faint)",
    wordBreak: "break-word",
  },
  btnPrimary: {
    height: 26,
    padding: "0 12px",
    background: "var(--ide-accent)",
    border: "1px solid var(--ide-accent)",
    borderRadius: 4,
    color: "var(--ide-accent-fg)",
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
  },
  btnDanger: {
    height: 26,
    padding: "0 12px",
    background: "var(--ide-danger)",
    border: "1px solid var(--ide-danger)",
    borderRadius: 4,
    color: "var(--ide-accent-fg)",
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
  },
  modalBackdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 200,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "var(--ide-backdrop)",
  },
  modalPanel: {
    width: "min(440px, calc(100vw - 32px))",
    padding: 16,
    borderRadius: 8,
    background: "var(--ide-side)",
    border: "1px solid var(--ide-border-strong)",
    boxShadow: "var(--ide-shadow-strong)",
    display: "flex",
    flexDirection: "column",
    gap: 10,
  },
  modalTitle: {
    fontSize: 13,
    fontWeight: 600,
    color: "var(--ide-text-strong)",
  },
  modalText: {
    fontSize: 11,
    lineHeight: 1.5,
    color: "var(--ide-text-soft)",
  },
  modalInput: {
    width: "100%",
    height: 30,
    padding: "0 9px",
    background: "var(--ide-input-bg)",
    border: "1px solid var(--ide-input-border)",
    borderRadius: 4,
    color: "var(--ide-text)",
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: 11,
    outline: "none",
    boxSizing: "border-box",
  },
  modalError: {
    fontSize: 11,
    color: "var(--ide-danger)",
    wordBreak: "break-word",
  },
  modalActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 2,
  },
  searchInput: {
    width: "100%",
    height: 26,
    padding: "0 8px",
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-input-border)",
    borderRadius: 4,
    color: "var(--ide-text)",
    fontSize: 11,
    outline: "none",
    marginBottom: 8,
  },
  searchResults: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  searchResultItem: {
    width: "100%",
    padding: "6px 8px",
    border: "none",
    background: "transparent",
    color: "var(--ide-text-soft)",
    fontSize: 11,
    textAlign: "left",
    cursor: "pointer",
    borderRadius: 4,
  },
};

function panelTabStyle(active: boolean): React.CSSProperties {
  return {
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: "0.06em",
    padding: "6px 10px",
    color: active ? "var(--ide-text-strong)" : "var(--ide-muted)",
    cursor: "pointer",
    borderBottom: active ? "2px solid var(--ide-accent)" : "transparent",
  };
}

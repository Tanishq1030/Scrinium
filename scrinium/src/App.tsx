import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Editor, { type Monaco } from "@monaco-editor/react";
import FilePreview from "./components/FilePreview";
import { TerminalDrawer } from "./components/TerminalDrawer";
import YggdrasilExplorer, {
  type WorkspaceNode,
} from "./components/YggdrasilExplorer";
import {
  scriniumIpc,
  type AuditHistoryEntry,
  type ReplaceResponse,
  type SearchResponse,
  type SearchWorkspaceOptions,
  type WorkspaceInfo,
  type WriteVerdict,
  type WriteApproval,
  type WriteWorkspaceOptions,
} from "./lib/ipc";
import {
  fileTypeLabel,
  getFileType,
  inferLanguage,
  isSvgPath,
  type FileViewKind,
} from "./lib/fileTypes";
import { fuzzyMatch, splitHighlight } from "./lib/palette";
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
  /** Text buffer; empty for pure preview tabs. */
  content: string;
  savedContent: string;
  language: string;
  kind: FileViewKind;
  /** Source editor vs rendered preview (SVG tabs can toggle both). */
  viewMode: "source" | "preview";
  mime: string;
  fileLabel: string;
  dirty: boolean;
  pinned: boolean;
}

/** A single editor split pane containing its own tab strip. */
interface TabGroup {
  id: string;
  tabs: OpenTab[];
  activeTabId: string | null;
}

/** Split tree node — either a leaf (TabGroup) or a branch with two children. */
type SplitNode =
  | { type: "leaf"; group: TabGroup }
  | {
      type: "branch";
      direction: "horizontal" | "vertical";
      /** 0..1 ratio of primary (first) child size. */
      ratio: number;
      primary: SplitNode;
      secondary: SplitNode;
    };

function createEmptyGroup(): TabGroup {
  return { id: crypto.randomUUID(), tabs: [], activeTabId: null };
}

function createLeaf(group: TabGroup): SplitNode {
  return { type: "leaf", group };
}

// Used in future PRs for programmatic splits
function createBranch(
  direction: "horizontal" | "vertical",
  primary: SplitNode,
  secondary: SplitNode,
  ratio = 0.5
): SplitNode {
  return { type: "branch", direction, ratio, primary, secondary };
}

// Suppress unused function warnings (used in later PRs)
void { createEmptyGroup, createLeaf, createBranch };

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

function tabMetaForPath(path: string): Pick<
  OpenTab,
  "kind" | "language" | "viewMode" | "mime" | "fileLabel"
> {
  const info = getFileType(path);
  return {
    kind: info.kind,
    language: info.language,
    // SVG opens rendered for quick inspection, with an "Edit Source" toggle.
    viewMode: info.kind === "text" && !info.isSvg ? "source" : "preview",
    mime: info.mime,
    fileLabel: info.isSvg ? "SVG (XML)" : info.kind === "text" ? info.language : info.label,
  };
}

function previewOnlyTab(path: string, kind: FileViewKind): OpenTab {
  const info = getFileType(path);
  return {
    id: path,
    path,
    content: "",
    savedContent: "",
    kind,
    language: info.kind === kind ? info.language : kind,
    viewMode: "preview",
    mime: info.kind === kind ? info.mime : "application/octet-stream",
    fileLabel: info.kind === kind ? info.label : `${kind} file`,
    dirty: false,
    pinned: false,
  };
}

/** Update a tab's metadata when its path changes via rename. */
function retargetTabForPath(tab: OpenTab, nextPath: string): OpenTab {
  const meta = tabMetaForPath(nextPath);
  if (tab.kind === "text") {
    if (tab.dirty || meta.kind === "text") {
      const info = getFileType(nextPath);
      const language = info.kind === "text" ? info.language : "plaintext";
      return {
        ...tab,
        id: nextPath,
        path: nextPath,
        kind: "text",
        language,
        fileLabel: info.kind === "text" ? fileTypeLabel(nextPath) : "plaintext",
        mime: "text/plain",
        viewMode: info.isSvg ? tab.viewMode : "source",
      };
    }
    return {
      ...previewOnlyTab(nextPath, meta.kind),
      pinned: tab.pinned,
    };
  }

  if (meta.kind !== "text") {
    return { ...tab, ...meta, id: nextPath, path: nextPath, viewMode: "preview" };
  }
  // A media preview renamed to a text extension: fall back to a binary info
  // view until the user reopens it as source.
  return { ...previewOnlyTab(nextPath, "binary"), pinned: tab.pinned };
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

/** Replace one lazily loaded folder's children in the explorer tree. */
function attachFolderChildren(
  nodes: WorkspaceNode[],
  targetPath: string,
  children: WorkspaceNode[]
): WorkspaceNode[] {
  return nodes.map((node) => {
    if (node.path === targetPath) {
      return { ...node, children, expanded: true };
    }
    if (node.type === "folder" && node.children) {
      return {
        ...node,
        children: attachFolderChildren(node.children, targetPath, children),
      };
    }
    return node;
  });
}

function workspaceBaseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

/** Highlight the matched slice of a search preview (UTF-16 offsets). */
function renderSearchPreview(
  preview: string,
  highlightStart: number | null,
  highlightEnd: number | null
): React.ReactNode {
  if (
    highlightStart === null ||
    highlightEnd === null ||
    highlightStart < 0 ||
    highlightEnd <= highlightStart ||
    highlightEnd > preview.length
  ) {
    return preview;
  }
  return (
    <>
      {preview.slice(0, highlightStart)}
      <mark className="scrinium-search-highlight" style={styles.searchHighlight}>
        {preview.slice(highlightStart, highlightEnd)}
      </mark>
      {preview.slice(highlightEnd)}
    </>
  );
}

/** Render a fuzzy-matched label with highlighted characters. */
function MatchText({
  text,
  indices,
}: {
  text: string;
  indices: number[];
}) {
  const segments = splitHighlight(text, indices);
  if (segments.length === 1 && !segments[0].match) {
    return <>{text}</>;
  }
  return (
    <>
      {segments.map((segment, index) =>
        segment.match ? (
          <mark
            key={index}
            className="scrinium-palette-match"
            style={styles.paletteMatch}
          >
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        )
      )}
    </>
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
  const [commandPaletteIndex, setCommandPaletteIndex] = useState(0);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState("");
  const [quickOpenIndex, setQuickOpenIndex] = useState(0);
  const [findRequest, setFindRequest] = useState(0);
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [fileSearchCaseSensitive, setFileSearchCaseSensitive] = useState(false);
  const [fileSearchWholeWord, setFileSearchWholeWord] = useState(false);
  const [fileSearchUseRegex, setFileSearchUseRegex] = useState(false);
  const [fileSearchIncludeGlobs, setFileSearchIncludeGlobs] = useState("");
  const [fileSearchExcludeGlobs, setFileSearchExcludeGlobs] = useState("");
  const [fileSearchResponse, setFileSearchResponse] = useState<SearchResponse | null>(
    null
  );
  const [fileSearchReplacement, setFileSearchReplacement] = useState("");
  const [fileSearchReplaceOpen, setFileSearchReplaceOpen] = useState(false);
  const [fileSearchReplaceBusy, setFileSearchReplaceBusy] = useState(false);
  const [fileSearchReplaceResult, setFileSearchReplaceResult] =
    useState<ReplaceResponse | null>(null);
  const [fileSearchReplaceError, setFileSearchReplaceError] = useState<
    string | null
  >(null);
  const [collapsedSearchPaths, setCollapsedSearchPaths] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [fileSearchNonce, setFileSearchNonce] = useState(0);
  const [fileSearchLoading, setFileSearchLoading] = useState(false);
  const [fileSearchError, setFileSearchError] = useState<string | null>(null);
  const searchRequestRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Workspace state
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo | null>(null);
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>([]);
  const [workspacePromptOpen, setWorkspacePromptOpen] = useState(false);
  const [workspacePromptValue, setWorkspacePromptValue] = useState("");
  const [workspacePromptError, setWorkspacePromptError] = useState<string | null>(null);
  const [workspacePromptBusy, setWorkspacePromptBusy] = useState(false);
  const [sessionRestored, setSessionRestored] = useState(false);

  // Unsaved-buffer guard for closing tabs and switching workspaces.
  const [unsavedConfirm, setUnsavedConfirm] = useState<
    | { kind: "closeTab"; tabId: string }
    | { kind: "switchWorkspace"; root: string }
    | null
  >(null);
  const [unsavedBusy, setUnsavedBusy] = useState<"save" | "discard" | null>(null);

  // File & tab state
  const [fileTree, setFileTree] = useState<WorkspaceNode[]>([]);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [splitRoot, setSplitRoot] = useState<SplitNode>(() =>
    createLeaf(createEmptyGroup())
  );
  const [focusedLeafId, setFocusedLeafId] = useState<string | null>(null);
  // Suppress unused setter warnings (used in later PRs)
  void { setSplitRoot, setFocusedLeafId };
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
  const lastFindRequestRef = useRef(0);
  const [pendingReveal, setPendingReveal] = useState<{
    path: string;
    line: number;
    column: number;
  } | null>(null);
  const pendingRevealRef = useRef<{
    path: string;
    line: number;
    column: number;
  } | null>(null);
  // Chord state for Ctrl+K based shortcuts
  const chordRef = useRef<"ctrl+k" | null>(null);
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
  const [approvalReviewOpen, setApprovalReviewOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [auditLog, setAuditLog] = useState<AuditHistoryEntry[]>([]);
  const [auditBusy, setAuditBusy] = useState<"export" | "clear" | null>(null);
  const [auditNotice, setAuditNotice] = useState<string | null>(null);

  // Derived
  const theme = useMemo(() => getTheme(themeId), [themeId]);
  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );
  const dirtyTabs = useMemo(() => tabs.filter((t) => t.dirty), [tabs]);
  const dirtyPaths = useMemo(
    () => new Set(dirtyTabs.map((t) => t.path)),
    [dirtyTabs]
  );
  const isDirty = activeTab ? activeTab.dirty : false;

  /** Collect all leaf groups from the split tree (for future PRs). */
  const allLeafGroups = useMemo(() => {
    const groups: TabGroup[] = [];
    function walk(node: SplitNode) {
      if (node.type === "leaf") {
        groups.push(node.group);
      } else {
        walk(node.primary);
        walk(node.secondary);
      }
    }
    walk(splitRoot);
    return groups;
  }, [splitRoot]);

  /** All tabs across all groups (for future PRs). */
  const allTabs = useMemo(
    () => allLeafGroups.flatMap((g) => g.tabs),
    [allLeafGroups]
  );

  /** The currently focused group (leaf containing focusedLeafId) or the first group (for future PRs). */
  const focusedGroup = useMemo(() => {
    if (focusedLeafId) {
      return allLeafGroups.find((g) => g.id === focusedLeafId) ?? allLeafGroups[0] ?? null;
    }
    return allLeafGroups[0] ?? null;
  }, [allLeafGroups, focusedLeafId]);

  // Suppress unused derived state warnings (used in later PRs)
  void { allTabs, focusedGroup };
  const fileSearchMatchCount = useMemo(
    () =>
      fileSearchResponse?.results.reduce(
        (sum, file) => sum + file.matches.length,
        0
      ) ?? 0,
    [fileSearchResponse]
  );
  const fileSearchOptions = useMemo<SearchWorkspaceOptions>(
    () => ({
      caseSensitive: fileSearchCaseSensitive,
      wholeWord: fileSearchWholeWord,
      useRegex: fileSearchUseRegex,
      includeGlobs: fileSearchIncludeGlobs.trim()
        ? [fileSearchIncludeGlobs.trim()]
        : [],
      excludeGlobs: fileSearchExcludeGlobs.trim()
        ? [fileSearchExcludeGlobs.trim()]
        : [],
    }),
    [
      fileSearchCaseSensitive,
      fileSearchWholeWord,
      fileSearchUseRegex,
      fileSearchIncludeGlobs,
      fileSearchExcludeGlobs,
    ]
  );
  const pendingApprovalTab = useMemo(
    () =>
      pendingApproval
        ? (tabs.find(
            (t) =>
              t.kind === "text" &&
              t.path === normalizeRelPath(pendingApproval.path)
          ) ?? null)
        : null,
    [pendingApproval, tabs]
  );
  const pendingPolicyLabel = workspaceInfo?.policyPath
    ? "Edit anchor.policy.toml"
    : "Create anchor.policy.toml";

  const openWorkspaceSearch = useCallback(() => {
    setSidebarCollapsed(false);
    setActivityTab("search");
  }, []);

  const queueReveal = useCallback(
    (
      target: { path: string; line: number; column: number } | null
    ) => {
      pendingRevealRef.current = target;
      setPendingReveal(target);
    },
    []
  );

  const openEditorFind = useCallback(() => {
    const editor = editorRef.current;
    if (
      !editor ||
      activeTab?.kind !== "text" ||
      activeTab.viewMode !== "source"
    ) {
      return;
    }
    editor.focus();
    const action = editor.getAction("actions.find");
    if (action) {
      void action.run();
    } else {
      editor.trigger("keyboard", "actions.find", null);
    }
  }, [activeTab]);

  const applyPendingReveal = useCallback((editor: any) => {
    const reveal = pendingRevealRef.current;
    if (!reveal || !editor) return;
    const model = editor.getModel();
    if (!model) return;
    const clean = (value: string) =>
      normalizeRelPath(value).replace(/^\/+/, "");
    const modelPath = clean(model.uri?.path ?? "");
    if (modelPath !== clean(reveal.path)) return;
    const line = Math.max(1, Math.min(reveal.line, model.getLineCount()));
    const column = Math.max(
      1,
      Math.min(reveal.column, model.getLineMaxColumn(line))
    );
    editor.setPosition({ lineNumber: line, column });
    editor.revealLineInCenter(line);
    editor.focus();
    if (pendingRevealRef.current === reveal) {
      pendingRevealRef.current = null;
    }
    setPendingReveal((current) => (current === reveal ? null : current));
  }, []);

  /* ------------------------------------------------------------------ */
  /* Helpers                                                            */
  /* ------------------------------------------------------------------ */

  const pushAuditLog = useCallback(
    (
      path: string,
      decision: "allow" | "block" | "require_approval",
      ruleIds: string[],
      layer: string,
      tone: "ok" | "warn" | "error",
      reason?: string
    ) => {
      const time = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const entry: AuditHistoryEntry = {
        time,
        path,
        decision,
        ruleIds,
        layer,
        tone,
        timestamp: Date.now(),
        ...(reason ? { reason } : {}),
      };
      setAuditLog((prev) => [entry, ...prev.slice(0, 499)]);
      // Persist off the UI thread; an append failure must not interrupt the
      // write verdict that produced it.
      void scriniumIpc.appendAuditHistory(entry).catch(() => {});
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

  const loadFolderChildren = useCallback(async (path: string) => {
    const normalized = normalizeRelPath(path).replace(/\/+$/, "");
    const children = await scriniumIpc.listWorkspaceFolder(normalized);
    setFileTree((prev) => attachFolderChildren(prev, normalized, children));
  }, []);

  /** Find the leaf group containing a tab with the given path, or the focused group. */
  function findGroupForPath(path: string): TabGroup | null {
    for (const group of allLeafGroups) {
      if (group.tabs.some((t) => t.path === path)) return group;
    }
    return focusedGroup;
  }

  /** Add a tab to a specific group, or the focused group if none specified. */
  function addTabToGroup(tab: OpenTab, targetGroup?: TabGroup) {
    const group = targetGroup ?? focusedGroup;
    if (!group) return;
    setSplitRoot((root) =>
      updateGroupTabs(root, group.id, (tabs) =>
        tabs.some((t) => t.path === tab.path) ? tabs : [...tabs, tab]
      )
    );
  }

  /** Set the active tab in a specific group. */
  function setGroupActiveTab(groupId: string, tabId: string | null) {
    setSplitRoot((root) =>
      updateGroupActiveTab(root, groupId, tabId)
    );
  }

  /** Update tabs in a group by group ID. */
  function updateGroupTabs(
    node: SplitNode,
    groupId: string,
    fn: (tabs: OpenTab[]) => OpenTab[]
  ): SplitNode {
    if (node.type === "leaf") {
      if (node.group.id === groupId) {
        return { ...node, group: { ...node.group, tabs: fn(node.group.tabs) } };
      }
      return node;
    }
    return {
      ...node,
      primary: updateGroupTabs(node.primary, groupId, fn),
      secondary: updateGroupTabs(node.secondary, groupId, fn),
    };
  }

  /** Update activeTabId in a group by group ID. */
  function updateGroupActiveTab(
    node: SplitNode,
    groupId: string,
    activeTabId: string | null
  ): SplitNode {
    if (node.type === "leaf") {
      if (node.group.id === groupId) {
        return { ...node, group: { ...node.group, activeTabId } };
      }
      return node;
    }
    return {
      ...node,
      primary: updateGroupActiveTab(node.primary, groupId, activeTabId),
      secondary: updateGroupActiveTab(node.secondary, groupId, activeTabId),
    };
  }

  /** Replace all tabs in a group. */
  function replaceGroupTabs(groupId: string, newTabs: OpenTab[]) {
    setSplitRoot((root) =>
      updateGroupTabs(root, groupId, () => newTabs)
    );
  }

  /** Remove a tab from its group. Empty groups are kept. */
  function removeTabFromGroup(tabId: string) {
    setSplitRoot((root) => removeTabFromGroupRecursive(root, tabId));
  }

  function removeTabFromGroupRecursive(node: SplitNode, tabId: string): SplitNode {
    if (node.type === "leaf") {
      const newTabs = node.group.tabs.filter((t) => t.id !== tabId);
      let newActive = node.group.activeTabId;
      if (node.group.activeTabId === tabId) {
        newActive = newTabs.length > 0 ? newTabs[newTabs.length - 1].id : null;
      }
      return { ...node, group: { ...node.group, tabs: newTabs, activeTabId: newActive } };
    }
    return {
      ...node,
      primary: removeTabFromGroupRecursive(node.primary, tabId),
      secondary: removeTabFromGroupRecursive(node.secondary, tabId),
    };
  }

  // Suppress unused warnings (used in PR 4+)
  void { findGroupForPath, addTabToGroup, setGroupActiveTab, replaceGroupTabs, removeTabFromGroup };

  // --------------------------------------------------------------------
  // Split manipulation helpers (PR 9)
  // --------------------------------------------------------------------

  /** Type guard for leaf nodes. */
  function isLeaf(node: SplitNode): node is SplitNode & { type: "leaf"; group: TabGroup } {
    return node.type === "leaf";
  }

  /** Find the leaf node containing the given group ID, and its parent branch (if any). */
  function findLeafNode(
    node: SplitNode,
    groupId: string,
    parent: SplitNode | null = null
  ): { leaf: SplitNode & { type: "leaf"; group: TabGroup }; parent: (SplitNode & { type: "branch" }) | null; isPrimary: boolean } | null {
    if (isLeaf(node)) {
      if (node.group.id === groupId) return { leaf: node, parent: parent as (SplitNode & { type: "branch" }) | null, isPrimary: false };
      return null;
    }
    // node is branch here
    const primary = findLeafNode(node.primary, groupId, node);
    if (primary) return { leaf: primary.leaf, parent: primary.parent, isPrimary: true };
    const secondary = findLeafNode(node.secondary, groupId, node);
    if (secondary) return { leaf: secondary.leaf, parent: secondary.parent, isPrimary: false };
    return null;
  }

  /** Find the sibling leaf of a given leaf within the same parent branch. */
  function findSiblingLeaf(
    root: SplitNode,
    groupId: string
  ): { leaf: SplitNode & { type: "leaf"; group: TabGroup }; parent: SplitNode & { type: "branch"; primary: SplitNode; secondary: SplitNode; direction: "horizontal" | "vertical"; ratio: number }; isPrimary: boolean } | null {
    const found = findLeafNode(root, groupId);
    if (!found || !found.parent) return null;
    const { parent, isPrimary } = found;
    const branchParent = parent as SplitNode & { type: "branch"; primary: SplitNode; secondary: SplitNode; direction: "horizontal" | "vertical"; ratio: number };
    const sibling = (isPrimary ? branchParent.secondary : branchParent.primary) as SplitNode & { type: "leaf"; group: TabGroup };
    return { leaf: sibling, parent: branchParent, isPrimary: !isPrimary };
  }

  /** Get the first leaf group ID in a split tree. */
  function getFirstLeafId(node: SplitNode): string | null {
    if (isLeaf(node)) return node.group.id;
    // node is branch
    return getFirstLeafId(node.primary);
  }

  /** Replace a node in the tree with a new node. */
  function replaceNode(root: SplitNode, target: SplitNode, replacement: SplitNode): SplitNode {
    if (root === target) return replacement;
    if (isLeaf(root)) return root;
    // root is branch
    return {
      ...root,
      primary: replaceNode(root.primary, target, replacement),
      secondary: replaceNode(root.secondary, target, replacement),
    };
  }

  /** Split a leaf vertically (side by side). Creates a new empty group as the secondary. */
  const splitLeafVertical = useCallback((groupId: string) => {
    setSplitRoot((root) => {
      const found = findLeafNode(root, groupId);
      if (!found) return root;
      const { leaf, parent, isPrimary } = found;
      const newGroup = createEmptyGroup();
      const newLeaf = createLeaf(newGroup);
      const newBranch = createBranch("vertical", leaf, newLeaf, 0.5);
      if (!parent) return newBranch;
      return {
        ...parent,
        [isPrimary ? "primary" : "secondary"]: newBranch,
      };
    });
    // Focus the new group
    setTimeout(() => {
      setSplitRoot((root) => {
        const sibling = findSiblingLeaf(root, groupId);
        if (!sibling) return root;
        setFocusedLeafId(sibling.leaf.group.id);
        return root;
      });
    }, 0);
  }, []);

  /** Split a leaf horizontally (stacked). Creates a new empty group as the secondary. */
  const splitLeafHorizontal = useCallback((groupId: string) => {
    setSplitRoot((root) => {
      const found = findLeafNode(root, groupId);
      if (!found) return root;
      const { leaf, parent, isPrimary } = found;
      const newGroup = createEmptyGroup();
      const newLeaf = createLeaf(newGroup);
      const newBranch = createBranch("horizontal", leaf, newLeaf, 0.5);
      if (!parent) return newBranch;
      return {
        ...parent,
        [isPrimary ? "primary" : "secondary"]: newBranch,
      };
    });
    // Focus the new group
    setTimeout(() => {
      setSplitRoot((root) => {
        const sibling = findSiblingLeaf(root, groupId);
        if (!sibling) return root;
        setFocusedLeafId(sibling.leaf.group.id);
        return root;
      });
    }, 0);
  }, []);

  /** Focus the adjacent pane in the given direction. */
  const focusAdjacentPane = useCallback((direction: "left" | "right" | "up" | "down") => {
    setSplitRoot((root) => {
      if (!focusedLeafId) return root;
      const sibling = findSiblingLeaf(root, focusedLeafId);
      if (!sibling) return root;
      const { parent, isPrimary } = sibling;
      const isHorizontal = parent.direction === "horizontal";

      // Determine if the sibling is in the requested direction
      const isCorrectDirection =
        (direction === "left" && isHorizontal && !isPrimary) ||
        (direction === "right" && isHorizontal && isPrimary) ||
        (direction === "up" && !isHorizontal && !isPrimary) ||
        (direction === "down" && !isHorizontal && isPrimary);

      if (isCorrectDirection) {
        setFocusedLeafId(sibling.leaf.group.id);
      }
      return root;
    });
  }, [focusedLeafId]);

  /** Close the pane (leaf group) containing the focused leaf. If it's the last pane, do nothing. */
  const closePane = useCallback(() => {
    setSplitRoot((root) => {
      if (!focusedLeafId) return root;
      const found = findLeafNode(root, focusedLeafId);
      if (!found || !found.parent) return root; // Only one pane, cannot close

      const { parent, isPrimary } = found;
      // parent is a branch node
      const branchParent = parent as SplitNode & { type: "branch"; primary: SplitNode; secondary: SplitNode };
      // Replace the parent branch with the sibling
      const survivor = isPrimary ? branchParent.secondary : branchParent.primary;
      if (branchParent === root) {
        setFocusedLeafId(
          survivor.type === "leaf" ? survivor.group.id : getFirstLeafId(survivor)
        );
        return survivor;
      }
      // Need to find and replace the parent in the tree
      return replaceNode(root, branchParent, survivor);
    });
  }, [focusedLeafId]);

  // Suppress unused warnings (used in keyboard shortcuts and command palette)
  void { splitLeafVertical, splitLeafHorizontal, focusAdjacentPane, closePane };

  const openFile = useCallback(
    async (relPath: string, reveal?: { line: number; column: number }) => {
      const trimmed = normalizeRelPath(relPath);
      if (!trimmed) return;
      const revealTarget = reveal
        ? { path: trimmed, line: reveal.line, column: reveal.column }
        : null;

      const existingGroup = findGroupForPath(trimmed);
      const existing = existingGroup?.tabs.find((t) => t.path === trimmed);
      if (existing) {
        if (
          revealTarget &&
          existing.kind === "text" &&
          existing.viewMode === "preview"
        ) {
          // Search results target source positions, so flip SVG tabs to source.
          addTabToGroup(
            { ...existing, viewMode: "source" },
            existingGroup ?? undefined
          );
        }
        queueReveal(revealTarget);
        if (existingGroup) {
          setGroupActiveTab(existingGroup.id, existing.id);
          setFocusedLeafId(existingGroup.id);
        }
        return;
      }

      const meta = tabMetaForPath(trimmed);
      if (meta.kind !== "text") {
        // Images, video, audio, PDFs and known binary files load lazily in
        // FilePreview, so opening large media does not block the workbench.
        const previewTab: OpenTab = {
          id: trimmed,
          path: trimmed,
          content: "",
          savedContent: "",
          ...meta,
          dirty: false,
          pinned: false,
        };
        addTabToGroup(previewTab);
        queueReveal(null);
        if (focusedGroup) {
          setGroupActiveTab(focusedGroup.id, previewTab.id);
        }
        return;
      }

      try {
        const content = await scriniumIpc.readWorkspaceFile(trimmed);
        const newTab: OpenTab = {
          // The workspace-relative path is both the stable tab id and the
          // Monaco model path, so opening a file twice cannot duplicate it.
          id: trimmed,
          path: trimmed,
          content,
          savedContent: content,
          ...meta,
          viewMode: revealTarget ? "source" : meta.viewMode,
          dirty: false,
          pinned: false,
        };
        addTabToGroup(newTab);
        queueReveal(revealTarget);
        if (focusedGroup) {
          setGroupActiveTab(focusedGroup.id, newTab.id);
        }
      } catch {
        // Unknown extensions may still be binary (not valid UTF-8). Open a
        // read-only preview instead of failing silently.
        const fallbackTab = previewOnlyTab(trimmed, "binary");
        addTabToGroup(fallbackTab);
        queueReveal(null);
        if (focusedGroup) {
          setGroupActiveTab(focusedGroup.id, fallbackTab.id);
        }
      }
    },
    // addTabToGroup and findGroupForPath are stable module-level functions
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allLeafGroups, focusedGroup, queueReveal]
  );

  function markSearchCriteriaChanged() {
    setFileSearchReplaceResult(null);
    setFileSearchReplaceError(null);
    if (fileSearchQuery.length > 0) {
      setFileSearchLoading(true);
      setFileSearchError(null);
    }
  }

  // Workspace content search, debounced so typing does not spawn a filesystem
  // walk per keystroke. Only the latest request id may update the results.
  useEffect(() => {
    const requestId = ++searchRequestRef.current;
    if (activityTab !== "search" || fileSearchQuery.length === 0) {
      return;
    }
    const timer = window.setTimeout(async () => {
      setFileSearchLoading(true);
      setFileSearchError(null);
      setFileSearchReplaceError(null);
      try {
        const response = await scriniumIpc.searchWorkspaceFiles(
          fileSearchQuery,
          fileSearchOptions
        );
        if (requestId !== searchRequestRef.current) return;
        setFileSearchResponse(response);
      } catch (err) {
        if (requestId !== searchRequestRef.current) return;
        setFileSearchResponse(null);
        setFileSearchError(err instanceof Error ? err.message : String(err));
      } finally {
        if (requestId === searchRequestRef.current) {
          setFileSearchLoading(false);
        }
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [
    activityTab,
    fileSearchQuery,
    fileSearchOptions,
    workspaceInfo?.root,
    fileSearchNonce,
  ]);

  const handleReplaceAll = useCallback(async () => {
    if (!fileSearchQuery || fileSearchReplaceBusy) return;
    setFileSearchReplaceBusy(true);
    setFileSearchReplaceError(null);
    setFileSearchReplaceResult(null);
    try {
      const result = await scriniumIpc.replaceWorkspaceFiles(
        fileSearchQuery,
        fileSearchReplacement,
        fileSearchOptions
      );
      setFileSearchReplaceResult(result);
      for (const file of result.files) {
        const decision: "allow" | "block" | "require_approval" = file.allowed
          ? "allow"
          : file.decision === "require_approval"
            ? "require_approval"
            : "block";
        const verdict: WriteVerdict = {
          allowed: file.allowed,
          reason: file.reason ?? undefined,
          layer: file.layer,
          decision,
          ruleIds: file.ruleIds,
          warning: file.warning,
        };
        setLastVerdict(verdict);
        if (file.allowed) {
          removeDiagnostic(file.path);
          pushAuditLog(
            file.path,
            "allow",
            file.ruleIds,
            file.layer,
            file.warning ? "warn" : "ok",
            file.reason ?? undefined
          );
        } else {
          addDiagnostic(file.path, verdict);
          pushAuditLog(
            file.path,
            decision,
            file.ruleIds,
            file.layer,
            decision === "require_approval" ? "warn" : "error",
            file.reason ?? undefined
          );
        }
      }
      if (result.replacedFiles > 0) {
        await refreshFileTree(false);
        // Refresh clean open tabs whose files were rewritten on disk. Dirty
        // buffers keep the user's edits and are never overwritten here.
        const modified = result.files
          .filter((file) => file.allowed)
          .map((file) => file.path);
        const loaded = await Promise.all(
          modified.map(async (path) => {
            try {
              return [path, await scriniumIpc.readWorkspaceFile(path)] as const;
            } catch {
              return null;
            }
          })
        );
        const updates = new Map(
          loaded.filter(
            (entry): entry is readonly [string, string] => entry !== null
          )
        );
        if (updates.size > 0) {
          setTabs((prev) =>
            prev.map((tab) => {
              if (tab.kind !== "text" || tab.dirty) return tab;
              const next = updates.get(tab.path);
              if (next === undefined) return tab;
              return { ...tab, content: next, savedContent: next, dirty: false };
            })
          );
        }
      }
      setFileSearchNonce((nonce) => nonce + 1);
    } catch (err) {
      setFileSearchReplaceError(err instanceof Error ? err.message : String(err));
    } finally {
      setFileSearchReplaceBusy(false);
    }
  }, [
    fileSearchQuery,
    fileSearchReplacement,
    fileSearchOptions,
    fileSearchReplaceBusy,
    addDiagnostic,
    removeDiagnostic,
    pushAuditLog,
    refreshFileTree,
  ]);

  /** Render the split layout recursively. */
  function renderSplitLayout(node: SplitNode, depth: number): React.ReactNode {
    // depth is used for unique keys in recursive rendering
    void depth;
    if (node.type === "leaf") {
      return renderLeafGroup(node.group, depth);
    }
    const isHorizontal = node.direction === "horizontal";
    return (
      <div
        key={`branch-${depth}`}
        style={
          isHorizontal ? styles.splitHorizontal : styles.splitVertical
        }
      >
        <div
          style={{ flex: node.ratio, minWidth: 0, minHeight: 0 }}
        >
          {renderSplitLayout(node.primary, depth + 1)}
        </div>
        <SplitHandle
          direction={node.direction}
          onDrag={(delta) => {
            const newRatio = Math.max(0.1, Math.min(0.9, node.ratio + delta));
            setSplitRoot((root) =>
              updateSplitRatio(root, node, newRatio)
            );
          }}
        />
        <div
          style={{ flex: 1 - node.ratio, minWidth: 0, minHeight: 0 }}
        >
          {renderSplitLayout(node.secondary, depth + 1)}
        </div>
      </div>
    );
  }

  function renderLeafGroup(group: TabGroup, depth: number): React.ReactNode {
  // depth is used for unique keys in recursive rendering
  void depth;
    const isFocused = focusedLeafId === group.id;
    return (
      <div
        key={`group-${group.id}`}
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          background: isFocused ? "var(--ide-bg)" : "transparent",
          outline: isFocused ? "1px solid var(--ide-accent)" : "none",
        }}
        onMouseDown={() => setFocusedLeafId(group.id)}
      >
        {/* Tab Strip */}
        <div style={styles.tabStrip}>
          <span style={styles.brandMark} title={`${theme.name} theme`}>
            SCRINIUM
          </span>
          {group.tabs.map((tab) => {
            const active = tab.id === group.activeTabId;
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
                onClick={() => {
                  setGroupActiveTab(group.id, tab.id);
                  setFocusedLeafId(group.id);
                }}
              >
                <span title={tab.path}>
                  {tab.path.split("/").pop()}
                  {tab.dirty ? " \u2022" : ""}
                  {tab.pinned ? " \u2605" : ""}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.id, e);
                  }}
                  style={styles.tabClose}
                  title="Close"
                >
                  \u00d7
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
            onClick={() => {
              setFocusedLeafId(group.id);
              beginNewFile();
            }}
            style={styles.newTabBtn}
            title="New File (Ctrl+N)"
          >
            +
          </button>
        </div>

        {/* Editor Mount */}
        <div className="scrinium-editor-mount" style={styles.editorMount}>
          {group.activeTabId ? (() => {
            const tab = group.tabs.find((t) => t.id === group.activeTabId)!;
            if (tab.kind !== "text") {
              return (
                <FilePreview
                  key={`${tab.path}:preview`}
                  path={tab.path}
                  kind={tab.kind}
                  mime={tab.mime}
                />
              );
            }
            if (tab.viewMode === "preview") {
              return (
                <FilePreview
                  key={`${tab.path}:svg`}
                  path={tab.path}
                  kind={tab.kind}
                  mime={tab.mime}
                  svgContent={tab.content}
                  onEditSource={() => setTabViewMode(tab.id, "source")}
                />
              );
            }
            return (
              <Editor
                height="100%"
                path={tab.path}
                beforeMount={handleEditorBeforeMount}
                theme={monacoThemeName(theme.id)}
                language={tab.language}
                value={tab.content}
                onChange={(val) => {
                  // Update the specific tab in this group
                  const idx = group.tabs.findIndex((t) => t.id === tab.id);
                  if (idx >= 0) {
                    const updated = {
                      ...group.tabs[idx],
                      content: val ?? "",
                      dirty: (val ?? "") !== group.tabs[idx].savedContent,
                    };
                    replaceGroupTabs(group.id, [
                      ...group.tabs.slice(0, idx),
                      updated,
                      ...group.tabs.slice(idx + 1),
                    ]);
                  }
                  if (pendingApproval && pendingApproval.path === tab.path) {
                    setPendingApproval(null);
                  }
                }}
                onMount={(editor) => {
                  if (isFocused) {
                    editorRef.current = editor;
                  }
                  editor.onDidChangeCursorPosition((e) => {
                    if (isFocused) {
                      setCursorPos({
                        line: e.position.lineNumber,
                        column: e.position.column,
                      });
                    }
                  });
                  editor.onDidChangeCursorSelection((e) => {
                    if (isFocused) {
                      const sel = e.selection;
                      setSelectionRange({
                        startLine: sel.startLineNumber,
                        startCol: sel.startColumn,
                        endLine: sel.endLineNumber,
                        endCol: sel.endColumn,
                      });
                    }
                  });
                  editor.onDidChangeModel(() => {
                    if (isFocused) {
                      const pos = editor.getPosition();
                      if (pos) {
                        setCursorPos({ line: pos.lineNumber, column: pos.column });
                      }
                      setSelectionRange(null);
                      applyPendingReveal(editor);
                    }
                    applyPendingReveal(editor);
                  });
                  applyPendingReveal(editor);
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
            );
          })() : (
            <div style={styles.emptyState}>
              <span style={{ fontSize: 24, color: "var(--ide-border-strong)" }}>📄</span>
              <p style={{ color: "var(--ide-muted)", marginTop: 8 }}>
                {workspaceInfo
                  ? `${workspaceInfo.name} \u2014 open a file from the Explorer or press Ctrl+P`
                  : "Loading workspace..."}
              </p>
            </div>
          )}
        </div>

        {/* Scoped approval card pinned under the editor */}
        {pendingApproval && (() => {
          const tab = group.tabs.find((t) => t.id === group.activeTabId);
          if (!tab || tab.path !== pendingApproval.path) return null;
          return (
            <div style={styles.approvalBanner}>
              <p style={styles.approvalBannerText}>
                <b style={{ color: "var(--ide-warn)" }}>
                  {pendingApproval.ruleIds.length > 0
                    ? pendingApproval.ruleIds.join(", ")
                    : "APPROVAL"}
                </b>{" "}
                \u2014 {pendingApproval.path} requires scoped approval.
                {pendingApproval.reason ? ` ${pendingApproval.reason}` : ""}
              </p>
              <button
                type="button"
                className="scrinium-approval-banner-review"
                onClick={() => setApprovalReviewOpen(true)}
                style={styles.btnGhostSmall}
              >
                Review\u2026
              </button>
              <button
                type="button"
                className="scrinium-approval-inline-approve"
                onClick={() => void approvePending()}
                style={styles.btnApproveInline}
              >
                Approve &amp; Write
              </button>
              <button
                type="button"
                className="scrinium-approval-inline-dismiss"
                onClick={() => {
                  setPendingApproval(null);
                  setApprovalReviewOpen(false);
                }}
                style={styles.btnGhostSmall}
              >
                Dismiss
              </button>
            </div>
          );
        })()}
      </div>
    );
  }

  // Suppress unused warnings (used in PR 8)
  void { renderSplitLayout };

  function updateSplitRatio(
    root: SplitNode,
    targetBranch: SplitNode,
    newRatio: number
  ): SplitNode {
    if (root.type === "leaf") return root;
    if (root === targetBranch) {
      return { ...root, ratio: newRatio };
    }
    return {
      ...root,
      primary: updateSplitRatio(root.primary, targetBranch, newRatio),
      secondary: updateSplitRatio(root.secondary, targetBranch, newRatio),
    };
  }

  function SplitHandle({ direction, onDrag }: { direction: "horizontal" | "vertical"; onDrag: (delta: number) => void }) {
    const [isDragging, setIsDragging] = useState(false);
    const startRef = useRef<{ x: number; y: number } | null>(null);

    const onMouseDown = (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(true);
      startRef.current = { x: e.clientX, y: e.clientY };
    };

    useEffect(() => {
      if (!isDragging) return;
      const onMove = (e: MouseEvent) => {
        if (!startRef.current) return;
        const delta = direction === "horizontal"
          ? (e.clientX - startRef.current.x) / 800 // rough viewport width
          : (e.clientY - startRef.current.y) / 600; // rough viewport height
        onDrag(delta);
      };
      const onUp = () => {
        setIsDragging(false);
        startRef.current = null;
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      return () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
    }, [isDragging, direction, onDrag]);

    return (
      <div
        style={
          direction === "horizontal"
            ? styles.splitHandleHorizontal
            : styles.splitHandleVertical
        }
        onMouseDown={onMouseDown}
      />
    );
  }

  useEffect(() => {
    if (activityTab === "search" && !sidebarCollapsed) {
      searchInputRef.current?.focus();
    }
  }, [activityTab, sidebarCollapsed]);

  // Apply a pending search-result jump once Monaco has switched models or
  // mounted (for example when an SVG tab flips from preview to source).
  useEffect(() => {
    if (!pendingReveal) return;
    const editor = editorRef.current;
    if (editor) applyPendingReveal(editor);
  }, [pendingReveal, activeTab?.id, activeTab?.viewMode, applyPendingReveal]);

  // Command palette "Find in File" bumps a request counter; the guard keeps
  // later tab changes from re-running the find action.
  useEffect(() => {
    if (findRequest === lastFindRequestRef.current) return;
    lastFindRequestRef.current = findRequest;
    openEditorFind();
  }, [findRequest, openEditorFind]);

  const closeTabNow = useCallback(
    (tabId: string) => {
      removeTabFromGroup(tabId);
    },
    []
  );

  const closeTab = useCallback(
    (tabId: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      const target = allTabs.find((t) => t.id === tabId);
      if (target?.dirty) {
        setUnsavedBusy(null);
        setUnsavedConfirm({ kind: "closeTab", tabId });
        return;
      }
      closeTabNow(tabId);
    },
    [allTabs, closeTabNow]
  );

  const setTabViewMode = useCallback(
    (tabId: string, viewMode: OpenTab["viewMode"]) => {
      for (const group of allLeafGroups) {
        const idx = group.tabs.findIndex((t) => t.id === tabId);
        if (idx >= 0) {
          addTabToGroup({ ...group.tabs[idx], viewMode }, group);
          break;
        }
      }
    },
    // addTabToGroup is a stable module-level function
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allLeafGroups]
  );

  const saveTab = useCallback(
    async (
      tab: OpenTab,
      targetPath: string,
      opts?: { approveOverride?: boolean; createOnly?: boolean }
    ): Promise<WriteVerdict | null> => {
      const path = normalizeRelPath(targetPath);
      if (tab.kind !== "text") return null;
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
          const info = getFileType(path);
          const language = info.kind === "text" ? info.language : "plaintext";
          const updatedTab: OpenTab = {
            ...tab,
            id: path,
            path,
            kind: "text" as const,
            language,
            fileLabel:
              info.kind === "text" ? fileTypeLabel(path) : "plaintext",
            mime: "text/plain",
            viewMode: info.isSvg ? tab.viewMode : "source",
            savedContent: tab.content,
            dirty: tab.content !== tab.content,
          };
          // Update the tab in its group
          for (const group of allLeafGroups) {
            const idx = group.tabs.findIndex((t) => t.id === tab.id);
            if (idx >= 0) {
              addTabToGroup(updatedTab, group);
              setGroupActiveTab(group.id, path);
              break;
            }
          }
          if (path === "anchor.policy.toml") {
            // Refresh WorkspaceInfo so policyPath reflects a newly created file.
            void scriniumIpc
              .getWorkspaceInfo()
              .then((info) => setWorkspaceInfo(info))
              .catch(() => {});
          }
          void refreshFileTree(false);
          pushAuditLog(
            path,
            "allow",
            verdict.ruleIds ?? [],
            verdict.layer ?? "layer-1",
            verdict.warning ? "warn" : "ok",
            verdict.reason ?? undefined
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
    // addTabToGroup, setGroupActiveTab, allLeafGroups are stable module-level functions/state
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      if (!activeTab || activeTab.kind !== "text") return;
      await saveTab(activeTab, activeTab.path, { approveOverride });
    },
    [activeTab, saveTab]
  );

  const approvePending = useCallback(async () => {
    if (!pendingApproval) return;
    const path = normalizeRelPath(pendingApproval.path);
    const tab = allTabs.find((t) => t.path === path && t.kind === "text");
    if (!tab) return;
    setApprovalReviewOpen(false);
    // Focus the group containing this tab
    const group = findGroupForPath(path);
    if (group) {
      setFocusedLeafId(group.id);
      setGroupActiveTab(group.id, tab.id);
    }
    await saveTab(tab, path, { approveOverride: true });
  },
  // findGroupForPath, setFocusedLeafId, setGroupActiveTab are stable module-level functions
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [pendingApproval, allTabs, saveTab]
);

  const openPolicyFile = useCallback(() => {
    if (workspaceInfo?.policyPath) {
      void openFile("anchor.policy.toml");
      return;
    }
    // No policy file yet: open the New File dialog prefilled at the root.
    setPathPrompt({ kind: "newFile" });
    setPathPromptValue("anchor.policy.toml");
    setPathPromptError(null);
  }, [workspaceInfo?.policyPath, openFile]);

  const handleExportAudit = useCallback(async () => {
    if (auditBusy) return;
    setAuditBusy("export");
    setAuditNotice(null);
    try {
      const exportedPath = await scriniumIpc.exportAuditHistory(auditLog);
      setAuditNotice(`Exported ${auditLog.length} event(s) to ${exportedPath}`);
    } catch (err) {
      setAuditNotice(
        `Export failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setAuditBusy(null);
    }
  }, [auditBusy, auditLog]);

  const closeTerminal = useCallback(() => setTerminalOpen(false), []);

  const handleClearAudit = useCallback(async () => {
    if (auditBusy) return;
    setAuditBusy("clear");
    setAuditNotice(null);
    try {
      await scriniumIpc.clearAuditHistory();
      setAuditLog([]);
      setAuditNotice("Audit history cleared.");
    } catch (err) {
      setAuditNotice(
        `Clear failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setAuditBusy(null);
    }
  }, [auditBusy]);

  const toggleSearchFileCollapsed = useCallback((path: string) => {
    setCollapsedSearchPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  /* ------------------------------------------------------------------ */
  /* Workspace switching                                                 */
  /* ------------------------------------------------------------------ */

  const openWorkspacePrompt = useCallback(() => {
    setWorkspacePromptValue(workspaceInfo?.root ?? "");
    setWorkspacePromptError(null);
    setWorkspacePromptOpen(true);
  }, [workspaceInfo]);

  const switchWorkspace = useCallback(async (root: string) => {
    const info = await scriniumIpc.openWorkspace(root);
    setWorkspaceInfo(info);
    // Everything below is scoped to the previous workspace: tabs, dirty
    // buffers, approvals, diagnostics, and logs must not leak across roots.
    setSplitRoot(createLeaf(createEmptyGroup()));
    setFocusedLeafId(null);
    setPendingApproval(null);
    setApprovalReviewOpen(false);
    setDiagnostics([]);
    setAuditLog([]);
    setAuditNotice(null);
    setAuditBusy(null);
    setLastVerdict(null);
    setContextMenu(null);
    setExplorerFilter("");
    setFileSearchQuery("");
    setFileSearchCaseSensitive(false);
    setFileSearchWholeWord(false);
    setFileSearchUseRegex(false);
    setFileSearchIncludeGlobs("");
    setFileSearchExcludeGlobs("");
    setFileSearchReplacement("");
    setFileSearchReplaceOpen(false);
    setFileSearchReplaceBusy(false);
    setFileSearchReplaceResult(null);
    setFileSearchReplaceError(null);
    setCollapsedSearchPaths(new Set());
    setFileSearchResponse(null);
    setFileSearchLoading(false);
    setFileSearchError(null);
    setPendingReveal(null);
    pendingRevealRef.current = null;
    setQuickOpenOpen(false);
    setQuickOpenQuery("");
    setQuickOpenIndex(0);
    setCommandPaletteOpen(false);
    setCommandPaletteQuery("");
    setCommandPaletteIndex(0);
    setTerminalOpen(false);
    setPathPrompt(null);
    setPathPromptError(null);
    setDeleteTarget(null);
    setDeleteError(null);
    try {
      const [nodes, history, recent] = await Promise.all([
        scriniumIpc.listWorkspaceFiles().catch(() => []),
        scriniumIpc.getAuditHistory().catch(() => []),
        scriniumIpc.getRecentWorkspaces().catch(() => []),
      ]);
      setFileTree(nodes);
      setAuditLog(history);
      setRecentWorkspaces(recent);
    } catch {
      setFileTree([]);
    }
    return info;
  }, []);

  async function performWorkspaceSwitch(path: string) {
    setWorkspacePromptError(null);
    setWorkspacePromptBusy(true);
    try {
      await switchWorkspace(path);
      setWorkspacePromptOpen(false);
      setWorkspacePromptValue("");
    } catch (err) {
      setWorkspacePromptError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorkspacePromptBusy(false);
    }
  }

  async function requestWorkspaceSwitch(path: string) {
    if (workspacePromptBusy) return;
    if (allTabs.some((t) => t.dirty)) {
      setWorkspacePromptError(null);
      setUnsavedBusy(null);
      setUnsavedConfirm({ kind: "switchWorkspace", root: path });
      return;
    }
    await performWorkspaceSwitch(path);
  }

  async function handleWorkspaceSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (workspacePromptBusy) return;
    const path = workspacePromptValue.trim();
    if (!path) {
      setWorkspacePromptError("Enter a workspace folder path.");
      return;
    }
    await requestWorkspaceSwitch(path);
  }

  async function handleUnsavedSave() {
    if (!unsavedConfirm || unsavedBusy) return;
    setUnsavedBusy("save");
    try {
      if (unsavedConfirm.kind === "closeTab") {
        const tab = tabs.find((t) => t.id === unsavedConfirm.tabId);
        if (!tab) {
          setUnsavedConfirm(null);
          return;
        }
        if (!tab.dirty) {
          closeTabNow(tab.id);
          setUnsavedConfirm(null);
          return;
        }
        const verdict = await saveTab(tab, tab.path);
        if (verdict?.allowed) {
          closeTabNow(tab.id);
        }
        setUnsavedConfirm(null);
        return;
      }

      const root = unsavedConfirm.root;
      let allSaved = true;
      for (const tab of dirtyTabs) {
        const verdict = await saveTab(tab, tab.path);
        if (!verdict?.allowed) {
          allSaved = false;
          break;
        }
      }
      setUnsavedConfirm(null);
      if (allSaved) {
        await performWorkspaceSwitch(root);
      } else {
        // Close the picker so the governance panel and diagnostics are visible.
        setWorkspacePromptOpen(false);
      }
    } finally {
      setUnsavedBusy(null);
    }
  }

  async function handleUnsavedDiscard() {
    if (!unsavedConfirm || unsavedBusy) return;
    const action = unsavedConfirm;
    setUnsavedBusy("discard");
    try {
      setUnsavedConfirm(null);
      if (action.kind === "closeTab") {
        closeTabNow(action.tabId);
      } else {
        await performWorkspaceSwitch(action.root);
      }
    } finally {
      setUnsavedBusy(null);
    }
  }

  async function handleBrowseWorkspace() {
    if (scriniumIpc.transport !== "tauri") {
      setWorkspacePromptError(
        "Native folder picker is available in the desktop app. Enter a folder path manually here."
      );
      return;
    }
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Open Workspace Folder",
      });
      const picked = Array.isArray(selected) ? selected[0] : selected;
      if (typeof picked === "string" && picked) {
        setWorkspacePromptValue(picked);
        setWorkspacePromptError(null);
      }
    } catch (err) {
      setWorkspacePromptError(err instanceof Error ? err.message : String(err));
    }
  }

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
    if (!activeTab || activeTab.kind !== "text") return;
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
            kind: "text",
            language: inferLanguage(target),
            viewMode: "source",
            mime: "text/plain",
            fileLabel: fileTypeLabel(target),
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
              return retargetTabForPath(t, nextPath);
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
          fileLabel: fileTypeLabel(target),
          viewMode: isSvgPath(target) ? tab.viewMode : "source",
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
    (async () => {
      try {
        const info = await scriniumIpc.getWorkspaceInfo();
        if (cancelled) return;
        setWorkspaceInfo(info);
        const [nodes, history, recent, session] = await Promise.all([
          scriniumIpc.listWorkspaceFiles().catch(() => null),
          scriniumIpc.getAuditHistory().catch(() => [] as AuditHistoryEntry[]),
          scriniumIpc.getRecentWorkspaces().catch(() => [] as string[]),
          scriniumIpc
            .getSessionState()
            .catch(() => ({ openTabs: [] as string[], activeTab: null })),
        ]);
        if (cancelled) return;
        setFileTree(
          nodes ?? (scriniumIpc.transport === "mock" ? MOCK_FILE_TREE : [])
        );
        setAuditLog(history);
        setRecentWorkspaces(recent);

        // Restore tabs from the persisted session (paths only; contents are
        // re-read from disk so unsaved edits are never silently resurrected).
        const restored: OpenTab[] = [];
        for (const rawPath of session.openTabs) {
          const path = normalizeRelPath(rawPath);
          if (!path || restored.some((tab) => tab.path === path)) continue;
          const meta = tabMetaForPath(path);
          if (meta.kind !== "text") {
            restored.push(previewOnlyTab(path, meta.kind));
            continue;
          }
          try {
            const content = await scriniumIpc.readWorkspaceFile(path);
            restored.push({
              id: path,
              path,
              content,
              savedContent: content,
              ...meta,
              dirty: false,
              pinned: false,
            });
          } catch {
            // Skip tabs whose file disappeared since the session was saved.
          }
        }
        if (cancelled) return;
        if (restored.length > 0) {
          const initialGroup = createEmptyGroup();
          const groupWithTabs = { ...initialGroup, tabs: restored };
          const wantedActive = session.activeTab
            ? normalizeRelPath(session.activeTab)
            : null;
          const restoredActive =
            restored.find((tab) => tab.path === wantedActive) ??
            restored[restored.length - 1];
          setSplitRoot(createLeaf({ ...groupWithTabs, activeTabId: restoredActive.id }));
          setFocusedLeafId(groupWithTabs.id);
        }
      } catch {
        // Keep a graceful state if the host cannot describe the workspace.
        // The built-in tree is only ever a fallback for the browser mock.
        if (!cancelled) {
          setFileTree(scriniumIpc.transport === "mock" ? MOCK_FILE_TREE : []);
        }
      } finally {
        if (!cancelled) setSessionRestored(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Persist open tabs (workspace-relative paths) after edits settle. This runs
  // only after the initial restore so a blank startup cannot erase a session.
  useEffect(() => {
    if (!sessionRestored || !workspaceInfo?.root) return;
    const timer = window.setTimeout(() => {
      void scriniumIpc
        .saveSessionState({
          openTabs: allTabs.map((tab) => tab.path),
          activeTab: activeTab?.path ?? null,
        })
        .catch(() => {});
    }, 200);
    return () => window.clearTimeout(timer);
  }, [sessionRestored, workspaceInfo?.root, allTabs, activeTab?.path]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Modal dialogs trap shortcuts; Escape dismisses them.
      if (unsavedConfirm) {
        if (e.key === "Escape" && !unsavedBusy) {
          setUnsavedConfirm(null);
        }
        return;
      }
      if (approvalReviewOpen) {
        if (e.key === "Escape") {
          setApprovalReviewOpen(false);
        }
        return;
      }
      if (pathPrompt || deleteTarget || workspacePromptOpen) {
        if (e.key === "Escape") {
          if (pathPrompt && !pathPromptBusy) {
            setPathPrompt(null);
            setPathPromptError(null);
          }
          if (deleteTarget && !deleteBusy) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
          if (workspacePromptOpen && !workspacePromptBusy) {
            setWorkspacePromptOpen(false);
            setWorkspacePromptError(null);
          }
        }
        return;
      }
      // Terminal drawer overlay toggle (Ctrl+`)
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        (e.key === "`" || e.code === "Backquote")
      ) {
        e.preventDefault();
        setTerminalOpen((open) => !open);
        return;
      }
      // The focused terminal owns its keystrokes (Ctrl+C, Ctrl+D, Escape, ...).
      if (
        (e.target instanceof Element &&
          e.target.closest(".scrinium-terminal-drawer") !== null) ||
        document.activeElement?.closest(".scrinium-terminal-drawer") != null
      ) {
        return;
      }
      // Switch workspace
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "o"
      ) {
        e.preventDefault();
        openWorkspacePrompt();
        return;
      }
      // Close active tab (dirty tabs route through the unsaved-changes guard)
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "w"
      ) {
        e.preventDefault();
        if (activeTabId) closeTab(activeTabId);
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
        setCommandPaletteIndex(0);
        setQuickOpenOpen(false);
        setQuickOpenQuery("");
        setQuickOpenIndex(0);
        return;
      }
      // Quick open
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setQuickOpenOpen(!quickOpenOpen);
        setQuickOpenQuery("");
        setQuickOpenIndex(0);
        setCommandPaletteOpen(false);
        setCommandPaletteQuery("");
        setCommandPaletteIndex(0);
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
      // Workspace search
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        openWorkspaceSearch();
        return;
      }
      // Find in current file (Monaco's built-in find widget)
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openEditorFind();
        return;
      }
      // Toggle sidebar
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((collapsed) => !collapsed);
        return;
      }
      // Split editor shortcuts
      // Ctrl+\ (split vertical)
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        (e.key === "\\" || e.code === "Backslash")
      ) {
        e.preventDefault();
        if (focusedLeafId) splitLeafVertical(focusedLeafId);
        return;
      }
      // Ctrl+K Ctrl+\ (split horizontal) - chord: Ctrl+K then Ctrl+\
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey && // In chord notation, we use Shift as part of the chord trigger
        !e.altKey &&
        (e.key === "\\" || e.code === "Backslash")
      ) {
        e.preventDefault();
        if (focusedLeafId) splitLeafHorizontal(focusedLeafId);
        return;
      }
      // Ctrl+K Ctrl+Arrow (focus adjacent pane) - chords
      // We track the Ctrl+K chord state via a ref
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        chordRef.current = "ctrl+k";
        return;
      }
      if (chordRef.current === "ctrl+k") {
        chordRef.current = null;
        if (!focusedLeafId) return;
        if ((e.ctrlKey || e.metaKey) && e.key === "ArrowLeft") {
          e.preventDefault();
          focusAdjacentPane("left");
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key === "ArrowRight") {
          e.preventDefault();
          focusAdjacentPane("right");
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key === "ArrowUp") {
          e.preventDefault();
          focusAdjacentPane("up");
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key === "ArrowDown") {
          e.preventDefault();
          focusAdjacentPane("down");
          return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "w") {
          e.preventDefault();
          closePane();
          return;
        }
      }
      if (e.key === "Escape") {
        setCommandPaletteOpen(false);
        setQuickOpenOpen(false);
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    workspacePromptOpen,
    workspacePromptBusy,
    openWorkspacePrompt,
    commandPaletteOpen,
    quickOpenOpen,
    openWorkspaceSearch,
    openEditorFind,
    saveFile,
    beginNewFile,
    beginSaveAs,
    pathPrompt,
    pathPromptBusy,
    deleteTarget,
    deleteBusy,
    unsavedConfirm,
    unsavedBusy,
    approvalReviewOpen,
    activeTabId,
    closeTab,
    focusedLeafId,
    splitLeafVertical,
    splitLeafHorizontal,
    focusAdjacentPane,
    closePane,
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
  const unsavedCloseTab =
    unsavedConfirm?.kind === "closeTab"
      ? (tabs.find((t) => t.id === unsavedConfirm.tabId) ?? null)
      : null;

  const commands: Array<{ label: string; action: () => void; hint: string }> = [
    { label: "Save File", action: () => void saveFile(false), hint: "Ctrl+S" },
    { label: "Save As...", action: beginSaveAs, hint: "Ctrl+Shift+S" },
    { label: "Switch Workspace...", action: openWorkspacePrompt, hint: "Ctrl+Shift+O" },
    {
      label: "Open File",
      action: () => {
        setQuickOpenOpen(true);
        setQuickOpenQuery("");
        setQuickOpenIndex(0);
      },
      hint: "Ctrl+P",
    },
    { label: "New File", action: () => beginNewFile(), hint: "Ctrl+N" },
    { label: "New Folder", action: () => beginNewFolder(), hint: "" },
    { label: "Refresh Explorer", action: () => void refreshFileTree(true), hint: "" },
    { label: "Toggle Governance", action: () => setActivityTab("governance"), hint: "" },
    { label: "Toggle Settings", action: () => setActivityTab("settings"), hint: "" },
    { label: "Close Tab", action: () => activeTabId && closeTab(activeTabId), hint: "Ctrl+W" },
    {
      label: "Find in File",
      action: () => setFindRequest((n) => n + 1),
      hint: "Ctrl+F",
    },
    { label: "Search in Files", action: () => openWorkspaceSearch(), hint: "Ctrl+Shift+F" },
    { label: "Toggle Sidebar", action: () => setSidebarCollapsed((c) => !c), hint: "Ctrl+B" },
    {
      label: "Toggle Terminal",
      action: () => setTerminalOpen((open) => !open),
      hint: "Ctrl+`",
    },
    { label: "Split Editor Right", action: () => focusedLeafId && splitLeafVertical(focusedLeafId), hint: "Ctrl+\\" },
    { label: "Split Editor Down", action: () => focusedLeafId && splitLeafHorizontal(focusedLeafId), hint: "Ctrl+K Ctrl+\\" },
    { label: "Focus Left Pane", action: () => focusAdjacentPane("left"), hint: "Ctrl+K Ctrl+Left" },
    { label: "Focus Right Pane", action: () => focusAdjacentPane("right"), hint: "Ctrl+K Ctrl+Right" },
    { label: "Focus Up Pane", action: () => focusAdjacentPane("up"), hint: "Ctrl+K Ctrl+Up" },
    { label: "Focus Down Pane", action: () => focusAdjacentPane("down"), hint: "Ctrl+K Ctrl+Down" },
    { label: "Close Pane", action: () => closePane(), hint: "Ctrl+K Ctrl+W" },
    ...THEMES.map((t) => ({
      label: `Theme: ${t.name}`,
      action: () => setThemeId(t.id),
      hint: t.id === themeId ? "active" : t.appearance,
    })),
  ];
  const filteredCommands: Array<{
    label: string;
    action: () => void;
    hint: string;
    score: number;
    indices: number[];
  }> = [];
  for (const cmd of commands) {
    const match = fuzzyMatch(commandPaletteQuery, cmd.label);
    if (!match) continue;
    filteredCommands.push({
      ...cmd,
      score: match.score,
      indices: match.indices,
    });
  }
  filteredCommands.sort((a, b) => b.score - a.score);
  const activeCommandIndex = Math.min(
    commandPaletteIndex,
    Math.max(0, filteredCommands.length - 1)
  );

  const filteredFiles: Array<{
    file: WorkspaceNode;
    score: number;
    nameIndices: number[];
    pathIndices: number[];
  }> = [];
  for (const file of flattenFiles(fileTree)) {
    const nameMatch = fuzzyMatch(quickOpenQuery, file.name);
    const pathMatch = fuzzyMatch(quickOpenQuery, file.path);
    if (!nameMatch && !pathMatch) continue;
    let score = nameMatch ? nameMatch.score + 4 : pathMatch!.score;
    if (nameMatch && pathMatch) {
      score = Math.max(nameMatch.score + 4, pathMatch.score);
    }
    if (tabs.some((tab) => tab.path === file.path)) score += 2;
    filteredFiles.push({
      file,
      score,
      nameIndices: nameMatch?.indices ?? [],
      pathIndices: nameMatch ? [] : (pathMatch?.indices ?? []),
    });
  }
  filteredFiles.sort(
    (a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path)
  );
  const visibleQuickOpenFiles = filteredFiles.slice(0, 50);
  const activeFileIndex = Math.min(
    quickOpenIndex,
    Math.max(0, visibleQuickOpenFiles.length - 1)
  );

  const runCommandAt = (index: number) => {
    const cmd = filteredCommands[index];
    if (!cmd) return;
    setCommandPaletteOpen(false);
    cmd.action();
  };

  const openQuickFileAt = (index: number) => {
    const entry = visibleQuickOpenFiles[index];
    if (!entry) return;
    setQuickOpenOpen(false);
    void openFile(entry.file.path);
  };

  useEffect(() => {
    const active = document.querySelector<HTMLElement>(
      '.scrinium-palette-item[data-active="true"]'
    );
    active?.scrollIntoView({ block: "nearest" });
  }, [
    commandPaletteOpen,
    quickOpenOpen,
    commandPaletteIndex,
    quickOpenIndex,
    commandPaletteQuery,
    quickOpenQuery,
  ]);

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
            <button
              type="button"
              onClick={openWorkspacePrompt}
              title={workspaceInfo?.root ?? "Choose a workspace folder"}
              style={styles.workspaceBanner}
              aria-label="Switch workspace"
            >
              <span style={styles.workspaceBannerText}>
                <span style={styles.workspaceBannerLabel}>WORKSPACE</span>
                <span style={styles.workspaceBannerName}>
                  {workspaceInfo?.name ?? "Loading…"}
                </span>
              </span>
              <span style={styles.workspaceBannerAction}>Switch</span>
            </button>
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
                onLoadChildren={(path) => loadFolderChildren(path)}
              />
            )}
          </div>
        )}

        {activityTab === "search" && (
          <div style={styles.sidebarBody}>
            <div style={styles.searchBar}>
              <input
                ref={searchInputRef}
                className="scrinium-search-input"
                value={fileSearchQuery}
                onChange={(e) => {
                  const value = e.target.value;
                  setFileSearchQuery(value);
                  setFileSearchReplaceResult(null);
                  setFileSearchReplaceError(null);
                  if (value.length === 0) {
                    searchRequestRef.current += 1;
                    setFileSearchResponse(null);
                    setFileSearchError(null);
                    setFileSearchLoading(false);
                  } else {
                    setFileSearchLoading(true);
                    setFileSearchError(null);
                  }
                }}
                placeholder="Search in files..."
                aria-label="Search in files"
                style={styles.searchInput}
              />
              <button
                type="button"
                className="scrinium-search-case"
                onClick={() => {
                  setFileSearchCaseSensitive((value) => !value);
                  markSearchCriteriaChanged();
                }}
                style={{
                  ...styles.searchToggle,
                  ...(fileSearchCaseSensitive ? styles.searchToggleActive : {}),
                }}
                title="Match Case"
                aria-label="Match Case"
                aria-pressed={fileSearchCaseSensitive}
              >
                Aa
              </button>
              <button
                type="button"
                className="scrinium-search-word"
                onClick={() => {
                  setFileSearchWholeWord((value) => !value);
                  markSearchCriteriaChanged();
                }}
                style={{
                  ...styles.searchToggle,
                  ...(fileSearchWholeWord ? styles.searchToggleActive : {}),
                }}
                title="Match Whole Word"
                aria-label="Match Whole Word"
                aria-pressed={fileSearchWholeWord}
              >
                W
              </button>
              <button
                type="button"
                className="scrinium-search-regex"
                onClick={() => {
                  setFileSearchUseRegex((value) => !value);
                  markSearchCriteriaChanged();
                }}
                style={{
                  ...styles.searchToggle,
                  ...(fileSearchUseRegex ? styles.searchToggleActive : {}),
                }}
                title="Use Regular Expression"
                aria-label="Use Regular Expression"
                aria-pressed={fileSearchUseRegex}
              >
                .*
              </button>
              <button
                type="button"
                className="scrinium-search-replace-toggle"
                onClick={() => setFileSearchReplaceOpen((open) => !open)}
                style={{
                  ...styles.searchToggle,
                  ...(fileSearchReplaceOpen ? styles.searchToggleActive : {}),
                }}
                title="Toggle Replace"
                aria-label="Toggle Replace"
                aria-pressed={fileSearchReplaceOpen}
              >
                ⇄
              </button>
            </div>
            {fileSearchReplaceOpen && (
              <div className="scrinium-replace-row" style={styles.searchBar}>
                <input
                  className="scrinium-replace-input"
                  value={fileSearchReplacement}
                  onChange={(e) => {
                    setFileSearchReplacement(e.target.value);
                    setFileSearchReplaceResult(null);
                  }}
                  placeholder="Replace with..."
                  aria-label="Replace with"
                  style={styles.searchInput}
                />
                <button
                  type="button"
                  className="scrinium-replace-all"
                  onClick={() => void handleReplaceAll()}
                  disabled={
                    fileSearchReplaceBusy ||
                    fileSearchQuery.length === 0 ||
                    fileSearchLoading
                  }
                  style={{
                    ...styles.replaceButton,
                    opacity:
                      fileSearchReplaceBusy ||
                      fileSearchQuery.length === 0 ||
                      fileSearchLoading
                        ? 0.55
                        : 1,
                    cursor:
                      fileSearchReplaceBusy ||
                      fileSearchQuery.length === 0 ||
                      fileSearchLoading
                        ? "default"
                        : "pointer",
                  }}
                  title="Replace all matches through the governance write pipeline"
                >
                  {fileSearchReplaceBusy ? "Replacing…" : "Replace All"}
                </button>
              </div>
            )}
            <div className="scrinium-search-filters" style={styles.searchFilters}>
              <input
                className="scrinium-search-include"
                value={fileSearchIncludeGlobs}
                onChange={(e) => {
                  setFileSearchIncludeGlobs(e.target.value);
                  markSearchCriteriaChanged();
                }}
                placeholder="include: src/**, *.ts"
                aria-label="Files to include globs"
                style={styles.searchFilterInput}
              />
              <input
                className="scrinium-search-exclude"
                value={fileSearchExcludeGlobs}
                onChange={(e) => {
                  setFileSearchExcludeGlobs(e.target.value);
                  markSearchCriteriaChanged();
                }}
                placeholder="exclude: tests/**, *.md"
                aria-label="Files to exclude globs"
                style={styles.searchFilterInput}
              />
            </div>
            <div
              className="scrinium-search-summary"
              style={styles.searchSummary}
              role="status"
            >
              {fileSearchLoading
                ? "Searching…"
                : fileSearchError
                  ? "Search failed"
                  : fileSearchResponse
                    ? fileSearchResponse.results.length === 0
                      ? "No matches"
                      : `${fileSearchMatchCount} match${
                          fileSearchMatchCount === 1 ? "" : "es"
                        } in ${fileSearchResponse.results.length} file${
                          fileSearchResponse.results.length === 1 ? "" : "s"
                        }`
                    : "Search across text files in this workspace."}
            </div>
            {fileSearchError && (
              <div className="scrinium-search-error" style={styles.searchError}>
                {fileSearchError}
              </div>
            )}
            {fileSearchReplaceError && (
              <div className="scrinium-replace-error" style={styles.searchError}>
                {fileSearchReplaceError}
              </div>
            )}
            {fileSearchReplaceResult && (
              <div className="scrinium-replace-summary" style={styles.replaceSummary}>
                <div style={{ fontWeight: 600 }}>
                  Replaced {fileSearchReplaceResult.totalReplacements} occurrence
                  {fileSearchReplaceResult.totalReplacements === 1 ? "" : "s"} in{" "}
                  {fileSearchReplaceResult.replacedFiles} file
                  {fileSearchReplaceResult.replacedFiles === 1 ? "" : "s"}.
                </div>
                {fileSearchReplaceResult.blockedFiles > 0 && (
                  <div style={{ color: "var(--ide-danger)", marginTop: 3 }}>
                    {fileSearchReplaceResult.blockedFiles} file
                    {fileSearchReplaceResult.blockedFiles === 1 ? "" : "s"}{" "}
                    blocked by governance.
                  </div>
                )}
                {fileSearchReplaceResult.files
                  .filter((file) => !file.allowed)
                  .map((file) => (
                    <div
                      key={file.path}
                      className="scrinium-replace-blocked"
                      style={styles.replaceBlockedRow}
                    >
                      {file.path}: {file.decision.toUpperCase()}
                      {file.ruleIds.length > 0
                        ? ` [${file.ruleIds.join(", ")}]`
                        : ""}
                      {file.reason ? ` — ${file.reason}` : ""}
                    </div>
                  ))}
              </div>
            )}
            {fileSearchResponse &&
              fileSearchResponse.results.length > 0 && (
                <div className="scrinium-search-results" style={styles.searchResults}>
                  {fileSearchResponse.results.map((file) => {
                    const collapsed = collapsedSearchPaths.has(file.path);
                    return (
                      <div key={file.path} style={styles.searchFileGroup}>
                        <button
                          type="button"
                          className="scrinium-search-file"
                          onClick={() => toggleSearchFileCollapsed(file.path)}
                          onDoubleClick={() => void openFile(file.path)}
                          aria-expanded={!collapsed}
                          style={styles.searchFileHeader}
                          title={`${file.path} — click to ${collapsed ? "expand" : "collapse"}, double-click to open`}
                        >
                          <span style={styles.searchFilePath}>{file.path}</span>
                          <span style={styles.searchFileCount}>
                            {file.matches.length}
                          </span>
                          <span
                            aria-hidden="true"
                            style={styles.searchCollapseArrow}
                          >
                            {collapsed ? "▸" : "▾"}
                          </span>
                        </button>
                        {!collapsed &&
                          file.matches.map((match, index) => (
                            <button
                              key={`${file.path}:${match.line}:${match.column}:${index}`}
                              type="button"
                              className="scrinium-search-match"
                              onClick={() =>
                                void openFile(file.path, {
                                  line: match.line,
                                  column: match.column,
                                })
                              }
                              style={styles.searchMatchItem}
                              title={`${file.path}:${match.line}:${match.column} — ${match.preview}`}
                            >
                              <span style={styles.searchMatchLocation}>
                                {match.line}:{match.column}
                              </span>
                              <span style={styles.searchMatchPreview}>
                                {renderSearchPreview(
                                  match.preview,
                                  match.highlightStart,
                                  match.highlightEnd
                                )}
                              </span>
                            </button>
                          ))}
                      </div>
                    );
                  })}
                </div>
              )}
            {fileSearchResponse?.truncated && (
              <div className="scrinium-search-footer" style={styles.searchFooter}>
                Showing the first 200 matches. Refine your search to narrow
                results.
              </div>
            )}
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
            <div style={styles.ruleCard}>
              <div style={styles.ruleTitle}>Policy File</div>
              <div style={styles.ruleMeta} title={workspaceInfo?.policyPath ?? ""}>
                {workspaceInfo?.policyPath
                  ? "anchor.policy.toml"
                  : "No anchor.policy.toml — default Layer-1 policy applies"}
              </div>
              <button
                type="button"
                className="scrinium-open-policy"
                onClick={openPolicyFile}
                style={{ ...styles.btnPrimary, width: "100%", marginTop: 8 }}
              >
                {pendingPolicyLabel}
              </button>
              <div style={styles.ruleMeta}>
                Saved policy edits take effect immediately for later checks.
              </div>
            </div>

            {pendingApproval && (
              <div
                className="scrinium-approval-card"
                style={styles.approvalCard}
              >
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
                  className="scrinium-approval-review"
                  onClick={() => setApprovalReviewOpen(true)}
                  style={{ ...styles.btnReject, marginTop: 8 }}
                >
                  Review Approval…
                </button>
                <button
                  type="button"
                  className="scrinium-approval-approve"
                  onClick={() => void approvePending()}
                  style={styles.btnApprove}
                >
                  Approve &amp; Write
                </button>
                <button
                  type="button"
                  className="scrinium-approval-reject"
                  onClick={() => {
                    setPendingApproval(null);
                    setApprovalReviewOpen(false);
                  }}
                  style={styles.btnReject}
                >
                  Cancel
                </button>
              </div>
            )}

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                marginTop: 12,
                fontSize: 10,
                color: "var(--ide-muted)",
                letterSpacing: "0.08em",
              }}
            >
              <span>RECENT VERDICTS</span>
              <span style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
                <button
                  type="button"
                  className="scrinium-audit-export"
                  onClick={() => void handleExportAudit()}
                  disabled={auditBusy !== null}
                  style={styles.auditAction}
                  title="Export audit history to a JSON file"
                >
                  {auditBusy === "export" ? "…" : "Export"}
                </button>
                <button
                  type="button"
                  className="scrinium-audit-clear"
                  onClick={() => void handleClearAudit()}
                  disabled={auditBusy !== null}
                  style={styles.auditAction}
                  title="Clear persisted audit history"
                >
                  {auditBusy === "clear" ? "…" : "Clear"}
                </button>
              </span>
            </div>
            {auditNotice && (
              <div className="scrinium-audit-notice" style={styles.auditNotice}>
                {auditNotice}
              </div>
            )}
            <div style={styles.verdictsList}>
              {auditLog.length === 0 ? (
                <span style={{ fontSize: 11, color: "var(--ide-faint)" }}>
                  No writes yet.
                </span>
              ) : (
                auditLog.map((entry, idx) => (
                  <div
                    key={idx}
                    className="scrinium-audit-row"
                    data-decision={entry.decision}
                    data-path={entry.path}
                    style={styles.verdictRow}
                  >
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
              <div style={styles.settingsTitle}>Workspace</div>
              <div style={styles.settingsDesc}>
                The open folder is remembered on this device and restored on
                the next launch.
              </div>
              <div style={styles.workspaceRootBox} title={workspaceInfo?.root ?? ""}>
                <code style={styles.workspaceRootPath}>
                  {workspaceInfo?.root ?? "Not loaded"}
                </code>
              </div>
              <button
                type="button"
                onClick={openWorkspacePrompt}
                style={styles.btnPrimary}
              >
                Switch Workspace...
              </button>
              {recentWorkspaces.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <div style={styles.settingsSubTitle}>RECENT WORKSPACES</div>
                  <div style={styles.recentList}>
                    {recentWorkspaces.map((path) => {
                      const current =
                        normalizeRelPath(path).toLowerCase() ===
                        normalizeRelPath(workspaceInfo?.root ?? "").toLowerCase();
                      return (
                        <button
                          key={path}
                          type="button"
                          className="scrinium-settings-recent"
                          title={path}
                          disabled={current}
                          onClick={() => {
                            setWorkspacePromptValue(path);
                            setWorkspacePromptError(null);
                            setWorkspacePromptOpen(true);
                          }}
                          style={{
                            ...styles.recentItem,
                            opacity: current ? 0.55 : 1,
                            cursor: current ? "default" : "pointer",
                          }}
                        >
                          <span style={styles.recentName}>
                            {workspaceBaseName(path)}
                          </span>
                          <span style={styles.recentPath}>{path}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div style={styles.settingsDivider} />

            <div style={styles.settingsSection}>
              <div style={styles.settingsTitle}>Scrinium Policy</div>
              <div style={styles.settingsDesc}>
                anchor.policy.toml governs Layer-1 and Layer-2 write guards.
                Open it in the editor to change protected patterns, delete
                ratio, or audit sidecar settings; saves run through governance.
              </div>
              <button
                type="button"
                onClick={openPolicyFile}
                style={styles.btnPrimary}
              >
                {pendingPolicyLabel}
              </button>
              {!workspaceInfo?.policyPath && (
                <div style={styles.settingsFoot}>
                  No anchor.policy.toml in this workspace — default Layer-1
                  policy applies.
                </div>
              )}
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
        {/* Editor Area - Split Layout */}
        <main style={styles.editorArea}>
          {renderSplitLayout(splitRoot, 0)}
        </main>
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

      {terminalOpen && <TerminalDrawer onClose={closeTerminal} />}

      {/* ===================== Status Bar ===================== */}
      <footer style={styles.statusBar}>
        <div style={styles.statusLeft}>
          <span style={styles.statusItem}>
            {activeTab ? activeTab.fileLabel : "plaintext"}
          </span>
          {activeTab?.kind === "text" && activeTab.viewMode === "source" ? (
            <>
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
            </>
          ) : activeTab ? (
            <span style={styles.statusItem}>Read-only preview</span>
          ) : null}
          {activeTab?.kind === "text" && isSvgPath(activeTab.path) && (
            <button
              type="button"
              onClick={() =>
                setTabViewMode(
                  activeTab.id,
                  activeTab.viewMode === "preview" ? "source" : "preview"
                )
              }
              style={styles.statusActionBtn}
              title="Toggle SVG preview and XML source"
            >
              {activeTab.viewMode === "preview"
                ? "Edit SVG Source"
                : "Preview SVG"}
            </button>
          )}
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
            className="scrinium-terminal-toggle"
            onClick={() => setTerminalOpen((open) => !open)}
            aria-pressed={terminalOpen}
            style={{
              ...styles.statusBtn,
              width: "auto",
              padding: "0 6px",
              fontSize: 10,
              fontWeight: 600,
              ...(terminalOpen
                ? {
                    background: "var(--ide-accent)",
                    color: "var(--ide-accent-fg)",
                  }
                : {}),
            }}
            title="Toggle Terminal (Ctrl+`)"
          >
            Terminal
          </button>
          <button
            type="button"
            onClick={() => {
              setCommandPaletteOpen((open) => !open);
              setCommandPaletteQuery("");
              setCommandPaletteIndex(0);
              setQuickOpenOpen(false);
              setQuickOpenQuery("");
              setQuickOpenIndex(0);
            }}
            style={styles.statusBtn}
            title="Command Palette (Ctrl+Shift+P)"
          >
            ⌘
          </button>
          <button
            type="button"
            onClick={() => void saveFile(false)}
            disabled={!activeTab || activeTab.kind !== "text" || !isDirty}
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
            title={
              activeTab && activeTab.kind !== "text"
                ? "Media and binary previews are read-only"
                : "Save (Ctrl+S)"
            }
          >
            {activeTab?.kind !== "text" && activeTab
              ? "Preview"
              : isDirty
                ? "● Save"
                : "Saved"}
          </button>
        </div>
      </footer>

      {/* ===================== Command Palette ===================== */}
      {commandPaletteOpen && (
        <div
          style={styles.commandPaletteBackdrop}
          onClick={() => setCommandPaletteOpen(false)}
        >
          <div
            className="scrinium-palette-dialog"
            role="dialog"
            aria-label="Command Palette"
            style={styles.commandPalette}
          >
            <input
              autoFocus
              className="scrinium-palette-input"
              role="combobox"
              aria-label="Command query"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls="scrinium-command-results"
              aria-activedescendant={
                filteredCommands.length > 0
                  ? `scrinium-command-${activeCommandIndex}`
                  : undefined
              }
              value={commandPaletteQuery}
              onChange={(e) => {
                setCommandPaletteQuery(e.target.value);
                setCommandPaletteIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  e.stopPropagation();
                  setCommandPaletteIndex((index) =>
                    filteredCommands.length === 0
                      ? 0
                      : (Math.min(index, filteredCommands.length - 1) + 1) %
                        filteredCommands.length
                  );
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  e.stopPropagation();
                  setCommandPaletteIndex((index) =>
                    filteredCommands.length === 0
                      ? 0
                      : (Math.min(index, filteredCommands.length - 1) +
                          filteredCommands.length -
                          1) %
                        filteredCommands.length
                  );
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  runCommandAt(activeCommandIndex);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setCommandPaletteOpen(false);
                }
              }}
              placeholder="Type a command (e.g. 'save', 'open file', 'governance')"
              style={styles.commandPaletteInput}
            />
            <div
              className="scrinium-palette-results"
              id="scrinium-command-results"
              role="listbox"
              aria-label="Commands"
              style={styles.commandPaletteResults}
            >
              {filteredCommands.length === 0 ? (
                <div
                  className="scrinium-palette-empty"
                  style={styles.paletteEmpty}
                >
                  No matching commands.
                </div>
              ) : (
                filteredCommands.map((cmd, idx) => {
                  const active = idx === activeCommandIndex;
                  return (
                    <button
                      key={cmd.label}
                      id={`scrinium-command-${idx}`}
                      className="scrinium-palette-item"
                      role="option"
                      aria-selected={active}
                      data-label={cmd.label}
                      data-active={active ? "true" : "false"}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        runCommandAt(idx);
                      }}
                      style={{
                        ...styles.commandPaletteItem,
                        background: active
                          ? "var(--ide-side-active)"
                          : "transparent",
                      }}
                    >
                      <span style={{ fontWeight: 600 }}>
                        <MatchText text={cmd.label} indices={cmd.indices} />
                      </span>
                      <span
                        style={{
                          marginLeft: "auto",
                          fontSize: 10,
                          color: "var(--ide-muted)",
                        }}
                      >
                        {cmd.hint}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            <div className="scrinium-palette-footer" style={styles.paletteFooter}>
              <span>
                {filteredCommands.length} command
                {filteredCommands.length === 1 ? "" : "s"}
              </span>
              <span>Up/Down navigate - Enter run - Esc close</span>
            </div>
          </div>
        </div>
      )}

      {/* ===================== Quick Open ===================== */}
      {quickOpenOpen && (
        <div
          style={styles.commandPaletteBackdrop}
          onClick={() => setQuickOpenOpen(false)}
        >
          <div
            className="scrinium-palette-dialog"
            role="dialog"
            aria-label="Quick Open"
            style={styles.commandPalette}
          >
            <input
              autoFocus
              className="scrinium-palette-input"
              role="combobox"
              aria-label="File query"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls="scrinium-file-results"
              aria-activedescendant={
                visibleQuickOpenFiles.length > 0
                  ? `scrinium-file-${activeFileIndex}`
                  : undefined
              }
              value={quickOpenQuery}
              onChange={(e) => {
                setQuickOpenQuery(e.target.value);
                setQuickOpenIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuickOpenIndex((index) =>
                    visibleQuickOpenFiles.length === 0
                      ? 0
                      : (Math.min(index, visibleQuickOpenFiles.length - 1) +
                          1) %
                        visibleQuickOpenFiles.length
                  );
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuickOpenIndex((index) =>
                    visibleQuickOpenFiles.length === 0
                      ? 0
                      : (Math.min(index, visibleQuickOpenFiles.length - 1) +
                          visibleQuickOpenFiles.length -
                          1) %
                        visibleQuickOpenFiles.length
                  );
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  openQuickFileAt(activeFileIndex);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuickOpenOpen(false);
                }
              }}
              placeholder="Open file..."
              style={styles.commandPaletteInput}
            />
            <div
              className="scrinium-palette-results"
              id="scrinium-file-results"
              role="listbox"
              aria-label="Files"
              style={styles.commandPaletteResults}
            >
              {visibleQuickOpenFiles.length === 0 ? (
                <div
                  className="scrinium-palette-empty"
                  style={styles.paletteEmpty}
                >
                  No matching files.
                </div>
              ) : (
                visibleQuickOpenFiles.map((entry, idx) => {
                  const active = idx === activeFileIndex;
                  return (
                    <button
                      key={entry.file.path}
                      id={`scrinium-file-${idx}`}
                      className="scrinium-palette-item"
                      role="option"
                      aria-selected={active}
                      data-label={entry.file.name}
                      data-path={entry.file.path}
                      data-active={active ? "true" : "false"}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openQuickFileAt(idx);
                      }}
                      style={{
                        ...styles.commandPaletteItem,
                        background: active
                          ? "var(--ide-side-active)"
                          : "transparent",
                      }}
                    >
                      <span>
                        <MatchText
                          text={entry.file.name}
                          indices={entry.nameIndices}
                        />
                      </span>
                      <span
                        style={{
                          marginLeft: "auto",
                          fontSize: 10,
                          color: "var(--ide-muted)",
                        }}
                      >
                        <MatchText
                          text={entry.file.path}
                          indices={entry.pathIndices}
                        />
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            <div className="scrinium-palette-footer" style={styles.paletteFooter}>
              <span>
                {filteredFiles.length} file
                {filteredFiles.length === 1 ? "" : "s"}
                {filteredFiles.length > visibleQuickOpenFiles.length
                  ? ` (showing ${visibleQuickOpenFiles.length})`
                  : ""}
              </span>
              <span>Up/Down navigate - Enter open - Esc close</span>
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
              {tabs.some(
                (t) => t.path === contextMenu.path && t.kind === "text"
              ) && (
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

      {/* ===================== Workspace Picker ===================== */}
      {workspacePromptOpen && (
        <div
          style={styles.modalBackdrop}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !workspacePromptBusy) {
              setWorkspacePromptOpen(false);
              setWorkspacePromptError(null);
            }
          }}
        >
          <form
            onSubmit={(e) => void handleWorkspaceSubmit(e)}
            style={{ ...styles.modalPanel, width: "min(560px, calc(100vw - 32px))" }}
            role="dialog"
            aria-modal="true"
            aria-label="Switch Workspace"
          >
            <div style={styles.modalTitle}>Switch Workspace</div>
            <div style={styles.modalText}>
              Choose the folder to open as a workspace. Tabs, diagnostics, and
              governance logs reset for the new folder. The choice is
              remembered on this device for the next launch.
            </div>
            <div style={styles.workspacePickerRow}>
              <input
                autoFocus
                value={workspacePromptValue}
                onChange={(e) => {
                  setWorkspacePromptValue(e.target.value);
                  if (workspacePromptError) setWorkspacePromptError(null);
                }}
                placeholder="C:\path\to\project or /home/user/project"
                aria-label="Workspace folder path"
                style={{ ...styles.modalInput, flex: 1, minWidth: 0 }}
                disabled={workspacePromptBusy}
              />
              <button
                type="button"
                onClick={() => void handleBrowseWorkspace()}
                disabled={workspacePromptBusy}
                style={styles.btnGhostSmall}
                title="Pick a folder with the native dialog"
              >
                Browse...
              </button>
            </div>
            <div style={styles.modalHint}>
              {scriniumIpc.transport === "tauri"
                ? "Use Browse... for the native folder picker, or paste an absolute folder path."
                : "Browser mock mode: enter any folder path. The native folder picker is available in the desktop app."}
            </div>
            {workspaceInfo && (
              <div style={styles.modalHint}>
                Current workspace:{" "}
                <code style={{ fontFamily: "'JetBrains Mono', monospace" }}>
                  {workspaceInfo.root}
                </code>
              </div>
            )}
            {recentWorkspaces.length > 0 && (
              <div
                className="scrinium-recent-workspaces"
                style={styles.recentListBox}
              >
                <div style={styles.settingsSubTitle}>RECENT WORKSPACES</div>
                <div style={styles.recentList}>
                  {recentWorkspaces.map((path) => {
                    const current =
                      normalizeRelPath(path).toLowerCase() ===
                      normalizeRelPath(workspaceInfo?.root ?? "").toLowerCase();
                    return (
                      <button
                        key={path}
                        type="button"
                        className="scrinium-recent-workspace"
                        disabled={current || workspacePromptBusy}
                        title={path}
                        onClick={() => {
                          setWorkspacePromptValue(path);
                          void requestWorkspaceSwitch(path);
                        }}
                        style={{
                          ...styles.recentItem,
                          opacity: current ? 0.55 : 1,
                          cursor:
                            current || workspacePromptBusy
                              ? "default"
                              : "pointer",
                        }}
                      >
                        <span style={styles.recentName}>
                          {workspaceBaseName(path)}
                          {current ? " (current)" : ""}
                        </span>
                        <span style={styles.recentPath}>{path}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {workspacePromptError && (
              <div style={styles.modalError} role="alert">
                {workspacePromptError}
              </div>
            )}
            <div style={styles.modalActions}>
              <button
                type="button"
                onClick={() => {
                  setWorkspacePromptOpen(false);
                  setWorkspacePromptError(null);
                }}
                disabled={workspacePromptBusy}
                style={styles.btnGhostSmall}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={workspacePromptBusy}
                style={{
                  ...styles.btnPrimary,
                  opacity: workspacePromptBusy ? 0.6 : 1,
                  cursor: workspacePromptBusy ? "default" : "pointer",
                }}
              >
                {workspacePromptBusy ? "Opening…" : "Open Workspace"}
              </button>
            </div>
          </form>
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
            {tabs.some(
              (t) =>
                t.dirty &&
                isPathAffected(t.path, deleteTarget.path, deleteTarget.type)
            ) && (
              <div style={styles.modalError}>
                Unsaved edits in open tabs under this entry will be discarded.
              </div>
            )}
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

      {/* ===================== Approval Review ===================== */}
      {approvalReviewOpen && pendingApproval && (
        <div
          style={styles.modalBackdrop}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setApprovalReviewOpen(false);
            }
          }}
        >
          <div
            className="scrinium-approval-dialog"
            style={{
              ...styles.modalPanel,
              width: "min(580px, calc(100vw - 32px))",
            }}
            role="dialog"
            aria-modal="true"
            aria-label="Approval Review"
          >
            <div style={styles.modalTitle}>Approval Review</div>
            <div style={styles.modalText}>
              Layer-2 requires scoped approval before this write can proceed.
              Confirm the exact file, rule ids, and content hash below.
            </div>
            <div style={styles.approvalReviewGrid}>
              <div style={styles.approvalReviewRow}>
                <span style={styles.approvalReviewLabel}>File</span>
                <code style={styles.inlineCode}>{pendingApproval.path}</code>
              </div>
              <div style={styles.approvalReviewRow}>
                <span style={styles.approvalReviewLabel}>Rules</span>
                <code style={styles.inlineCode}>
                  {pendingApproval.ruleIds.length > 0
                    ? pendingApproval.ruleIds.join(", ")
                    : "—"}
                </code>
              </div>
              <div style={styles.approvalReviewRow}>
                <span style={styles.approvalReviewLabel}>Reason</span>
                <span style={{ fontSize: 11, color: "var(--ide-text-soft)" }}>
                  {pendingApproval.reason}
                </span>
              </div>
              <div style={styles.approvalReviewRow}>
                <span style={styles.approvalReviewLabel}>Content SHA-256</span>
                <code
                  style={{
                    ...styles.inlineCode,
                    wordBreak: "break-all",
                    fontSize: 9.5,
                  }}
                >
                  {pendingApproval.sha256}
                </code>
              </div>
              <div style={styles.approvalReviewRow}>
                <span style={styles.approvalReviewLabel}>Review time</span>
                <span style={{ fontSize: 11, color: "var(--ide-text-soft)" }}>
                  {new Date(pendingApproval.timestamp).toLocaleString()}
                </span>
              </div>
            </div>
            {pendingApprovalTab ? (
              <pre
                className="scrinium-approval-preview"
                style={styles.approvalPreview}
              >
                {pendingApprovalTab.content.length > 4000
                  ? `${pendingApprovalTab.content.slice(0, 4000)}\n…`
                  : pendingApprovalTab.content}
              </pre>
            ) : (
              <div style={styles.modalError}>
                The related text buffer is no longer open. Dismiss this
                approval and save the file again to request a fresh review.
              </div>
            )}
            <div style={styles.modalHint}>
              Approval is bound to (relPath, contentSha256, ruleIds). Editing
              the buffer changes the hash and requires another review.
            </div>
            <div style={styles.modalActions}>
              <button
                type="button"
                onClick={() => setApprovalReviewOpen(false)}
                style={styles.btnGhostSmall}
              >
                Cancel
              </button>
              <button
                type="button"
                className="scrinium-approval-dialog-approve"
                onClick={() => void approvePending()}
                disabled={!pendingApprovalTab}
                style={{
                  ...styles.btnPrimary,
                  opacity: pendingApprovalTab ? 1 : 0.5,
                  cursor: pendingApprovalTab ? "pointer" : "default",
                }}
              >
                Approve &amp; Write
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================== Unsaved Changes Guard ===================== */}
      {unsavedConfirm && (
        <div
          style={styles.modalBackdrop}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !unsavedBusy) {
              setUnsavedConfirm(null);
            }
          }}
        >
          <div
            className="scrinium-unsaved-dialog"
            style={{
              ...styles.modalPanel,
              width: "min(480px, calc(100vw - 32px))",
            }}
            role="dialog"
            aria-modal="true"
            aria-label="Unsaved Changes"
          >
            <div style={styles.modalTitle}>Unsaved Changes</div>
            <div style={styles.modalText}>
              {unsavedConfirm.kind === "closeTab" ? (
                <>
                  Save changes to{" "}
                  <code style={styles.inlineCode}>
                    {unsavedCloseTab?.path ?? "this file"}
                  </code>{" "}
                  before closing? Unsaved edits are lost if you discard them.
                </>
              ) : (
                <>
                  You have unsaved changes in {dirtyTabs.length} file
                  {dirtyTabs.length === 1 ? "" : "s"}. Save them before
                  switching workspaces? Unsaved edits are lost if you discard
                  them.
                </>
              )}
            </div>
            {unsavedConfirm.kind === "switchWorkspace" && (
              <div className="scrinium-unsaved-list" style={styles.unsavedList}>
                {dirtyTabs.map((tab) => (
                  <div key={tab.id} style={styles.unsavedItem}>
                    {tab.path}
                  </div>
                ))}
              </div>
            )}
            <div style={styles.modalActions}>
              <button
                type="button"
                onClick={() => setUnsavedConfirm(null)}
                disabled={unsavedBusy !== null}
                style={styles.btnGhostSmall}
              >
                Cancel
              </button>
              <button
                type="button"
                className="scrinium-unsaved-discard"
                onClick={() => void handleUnsavedDiscard()}
                disabled={unsavedBusy !== null}
                style={{
                  ...styles.btnDanger,
                  opacity: unsavedBusy ? 0.6 : 1,
                  cursor: unsavedBusy ? "default" : "pointer",
                }}
              >
                {unsavedBusy === "discard"
                  ? "Discarding…"
                  : unsavedConfirm.kind === "closeTab"
                    ? "Discard"
                    : "Discard All"}
              </button>
              <button
                type="button"
                className="scrinium-unsaved-save"
                onClick={() => void handleUnsavedSave()}
                disabled={unsavedBusy !== null}
                style={{
                  ...styles.btnPrimary,
                  opacity: unsavedBusy ? 0.6 : 1,
                  cursor: unsavedBusy ? "default" : "pointer",
                }}
              >
                {unsavedBusy === "save"
                  ? "Saving…"
                  : unsavedConfirm.kind === "closeTab"
                    ? "Save"
                    : "Save All"}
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
    borderWidth: 1,
    borderStyle: "solid",
    whiteSpace: "nowrap",
  },
  tab: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "0 10px",
    fontSize: 12,
    borderTopWidth: 2,
    borderTopStyle: "solid",
    borderTopColor: "transparent",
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
  splitHorizontal: {
    display: "flex",
    flexDirection: "row",
    height: "100%",
    minHeight: 0,
  },
  splitVertical: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
  },
  splitHandleHorizontal: {
    width: 4,
    cursor: "ew-resize",
    background: "var(--ide-border)",
    transition: "background 0.1s",
  },
  splitHandleVertical: {
    height: 4,
    cursor: "ns-resize",
    background: "var(--ide-border)",
    transition: "background 0.1s",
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
  paletteMatch: {
    background: "var(--ide-accent-soft)",
    color: "var(--ide-accent)",
    borderRadius: 2,
    padding: "0 1px",
  },
  paletteEmpty: {
    padding: "14px 16px",
    fontSize: 12,
    color: "var(--ide-muted)",
  },
  paletteFooter: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    padding: "6px 12px",
    borderTop: "1px solid var(--ide-border)",
    background: "var(--ide-bar)",
    color: "var(--ide-muted)",
    fontSize: 10,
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
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--ide-border)",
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
  inlineCode: {
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: 10.5,
    color: "var(--ide-text)",
    wordBreak: "break-all",
  },
  unsavedList: {
    display: "flex",
    flexDirection: "column",
    gap: 3,
    maxHeight: 140,
    overflowY: "auto",
    padding: "6px 8px",
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-border)",
    borderRadius: 4,
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: 10.5,
    color: "var(--ide-text-soft)",
  },
  unsavedItem: {
    wordBreak: "break-all",
  },
  modalActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 2,
  },
  searchBar: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    marginBottom: 6,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    height: 26,
    padding: "0 8px",
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-input-border)",
    borderRadius: 4,
    color: "var(--ide-text)",
    fontSize: 11,
    outline: "none",
  },
  searchToggle: {
    width: 28,
    height: 26,
    flexShrink: 0,
    padding: 0,
    background: "var(--ide-btn-bg)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--ide-border-strong)",
    borderRadius: 4,
    color: "var(--ide-muted)",
    fontSize: 10,
    fontWeight: 700,
    cursor: "pointer",
  },
  searchToggleActive: {
    background: "var(--ide-accent)",
    borderColor: "var(--ide-accent)",
    color: "var(--ide-bg)",
  },
  searchSummary: {
    fontSize: 10,
    color: "var(--ide-muted)",
    marginBottom: 8,
    lineHeight: 1.4,
  },
  searchError: {
    fontSize: 10,
    color: "var(--ide-danger)",
    marginBottom: 8,
    wordBreak: "break-word",
  },
  searchResults: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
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
  searchFileGroup: {
    display: "flex",
    flexDirection: "column",
    gap: 1,
  },
  searchFileHeader: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    width: "100%",
    padding: "4px 6px",
    border: "none",
    background: "transparent",
    color: "var(--ide-text)",
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
    borderRadius: 4,
    textAlign: "left",
  },
  searchFilePath: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  searchFileCount: {
    flexShrink: 0,
    fontSize: 9,
    fontWeight: 600,
    padding: "1px 5px",
    borderRadius: 8,
    background: "var(--ide-btn-bg)",
    color: "var(--ide-muted)",
  },
  searchMatchItem: {
    display: "flex",
    alignItems: "baseline",
    gap: 6,
    width: "100%",
    padding: "3px 6px 3px 14px",
    border: "none",
    background: "transparent",
    color: "var(--ide-text-soft)",
    fontSize: 10,
    cursor: "pointer",
    borderRadius: 4,
    textAlign: "left",
  },
  searchMatchLocation: {
    flexShrink: 0,
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: 9,
    color: "var(--ide-muted)",
  },
  searchMatchPreview: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontFamily: "'JetBrains Mono', monospace",
  },
  searchFooter: {
    marginTop: 8,
    fontSize: 10,
    color: "var(--ide-muted)",
    lineHeight: 1.4,
  },
  searchHighlight: {
    background: "var(--ide-warn-bg)",
    color: "var(--ide-warn)",
    borderRadius: 2,
    padding: "0 1px",
  },
  replaceButton: {
    height: 26,
    padding: "0 8px",
    flexShrink: 0,
    background: "var(--ide-accent)",
    border: "1px solid var(--ide-accent)",
    borderRadius: 4,
    color: "var(--ide-accent-fg)",
    fontSize: 10,
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  searchFilters: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    marginBottom: 8,
  },
  searchFilterInput: {
    width: "100%",
    height: 24,
    padding: "0 8px",
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-input-border)",
    borderRadius: 4,
    color: "var(--ide-text-soft)",
    fontSize: 10,
    outline: "none",
    boxSizing: "border-box",
  },
  replaceSummary: {
    marginBottom: 8,
    padding: "6px 8px",
    borderRadius: 4,
    background: "var(--ide-card-bg)",
    border: "1px solid var(--ide-border)",
    color: "var(--ide-text-soft)",
    fontSize: 10,
    lineHeight: 1.45,
  },
  replaceBlockedRow: {
    marginTop: 4,
    color: "var(--ide-danger)",
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: 9.5,
    wordBreak: "break-word",
  },
  searchCollapseArrow: {
    flexShrink: 0,
    fontSize: 9,
    color: "var(--ide-muted)",
  },
  auditAction: {
    height: 20,
    padding: "0 6px",
    background: "var(--ide-btn-bg)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 3,
    color: "var(--ide-text-soft)",
    fontSize: 9,
    cursor: "pointer",
    letterSpacing: 0,
  },
  auditNotice: {
    marginTop: 6,
    fontSize: 9.5,
    lineHeight: 1.4,
    color: "var(--ide-muted)",
    wordBreak: "break-word",
  },
  settingsSubTitle: {
    fontSize: 9,
    fontWeight: 700,
    letterSpacing: "0.09em",
    color: "var(--ide-muted)",
    marginBottom: 5,
  },
  recentList: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
  },
  recentListBox: {
    padding: "8px 9px",
    borderRadius: 5,
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-border)",
    maxHeight: 180,
    overflowY: "auto",
  },
  recentItem: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 1,
    width: "100%",
    padding: "5px 7px",
    background: "var(--ide-card-bg)",
    border: "1px solid var(--ide-border)",
    borderRadius: 4,
    color: "var(--ide-text)",
    textAlign: "left",
    font: "inherit",
  },
  recentName: {
    fontSize: 10.5,
    fontWeight: 600,
    color: "var(--ide-text-strong)",
  },
  recentPath: {
    width: "100%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: 9,
    color: "var(--ide-muted)",
    fontFamily: "'JetBrains Mono', monospace",
  },
  approvalReviewGrid: {
    display: "flex",
    flexDirection: "column",
    gap: 5,
    padding: "8px 9px",
    borderRadius: 5,
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-border)",
  },
  approvalReviewRow: {
    display: "flex",
    alignItems: "baseline",
    gap: 8,
  },
  approvalReviewLabel: {
    width: 96,
    flexShrink: 0,
    fontSize: 9.5,
    fontWeight: 600,
    letterSpacing: "0.04em",
    color: "var(--ide-muted)",
    textTransform: "uppercase",
  },
  approvalPreview: {
    margin: 0,
    padding: "8px 9px",
    maxHeight: 160,
    overflow: "auto",
    borderRadius: 5,
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-border)",
    color: "var(--ide-text-soft)",
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: 10,
    lineHeight: 1.5,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  workspaceBanner: {
    width: "100%",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    padding: "7px 9px",
    marginBottom: 8,
    background: "var(--ide-side)",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 5,
    color: "var(--ide-text)",
    cursor: "pointer",
    textAlign: "left",
    boxSizing: "border-box",
  },
  workspaceBannerText: {
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    gap: 2,
  },
  workspaceBannerLabel: {
    fontSize: 8,
    fontWeight: 700,
    letterSpacing: "0.1em",
    color: "var(--ide-muted)",
  },
  workspaceBannerName: {
    fontSize: 11,
    fontWeight: 600,
    color: "var(--ide-text-strong)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  workspaceBannerAction: {
    fontSize: 10,
    fontWeight: 600,
    color: "var(--ide-accent)",
    flexShrink: 0,
  },
  workspaceRootBox: {
    padding: "6px 8px",
    marginBottom: 8,
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-border)",
    borderRadius: 4,
    overflowX: "auto",
  },
  workspaceRootPath: {
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: 10,
    color: "var(--ide-text-soft)",
    whiteSpace: "nowrap",
  },
  workspacePickerRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
  },
  modalHint: {
    fontSize: 10,
    lineHeight: 1.5,
    color: "var(--ide-muted)",
    wordBreak: "break-word",
  },
  statusActionBtn: {
    height: 18,
    padding: "0 7px",
    border: "1px solid var(--ide-status-btn-bg)",
    borderRadius: 3,
    background: "var(--ide-status-btn-bg)",
    color: "var(--ide-status-fg)",
    fontSize: 10,
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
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

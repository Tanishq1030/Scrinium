# Split Editor Panes

Scrinium supports splitting the editor into multiple panes, each with its own tab strip and editor instance. This enables side-by-side or stacked editing workflows.

---

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+\` | Split editor vertically (new pane to the right) |
| `Ctrl+Shift+\` | Split editor horizontally (new pane below) |
| Click pane | Focus that pane |
| `Ctrl+W` | Close active tab; if pane becomes empty, close the pane |

---

## How It Works

### Single Split Tree
All tab state lives in a single **split tree** (`Layout<OpenTab>`). The tree is either:
- A **leaf** containing one pane (`Group` = tabs[] + activeTabId)
- A **branch** with two children (`primary` + `secondary`) and a direction (`row` = horizontal split, `column` = vertical split)

The focused pane is tracked by `Layout.focus` (the group ID of the active pane).

### File Isolation
A file can only be open in **one pane** at a time. Opening a file that already exists in another pane jumps focus to that pane instead of duplicating the tab.

### Pane Lifecycle
- **Split right** (`Ctrl+\`): Inserts a new leaf as the secondary child of the focused leaf's parent, direction `row`. Focus moves to the new pane.
- **Split down** (`Ctrl+Shift+\`): Same but direction `column`.
- **Close tab** (`Ctrl+W`): Removes the tab. If the pane becomes empty, `closePane` merges its tabs into the sibling pane and removes the branch.
- **Empty pane close**: `Ctrl+W` in an empty pane triggers `closePane` directly.

---

## Architecture

### `lib/splitTree.ts` (Pure TS, no React)
Core data structures and immutable tree operations:
```ts
interface Group<T> { id: string; tabs: T[]; activeTabId: string | null }
type Direction = "row" | "column"
type Node<T> = { type: "leaf"; group: Group<T> } | { type: "branch"; id: string; direction: Direction; primary: Node<T>; secondary: Node<T> }
interface Layout<T> { root: Node<T>; focus: string }

// Operations
emptyLayout<T>(): Layout<T>
groups<T>(node): Group<T>[]
mapGroups<T>(node, fn): Node<T>
split<T>(layout, direction): Layout<T>
closePane<T>(layout): Layout<T>
```

### React Integration (`App.tsx`)
```tsx
// Single state: the entire split tree
const [layout, setLayout] = useState(() => tree.emptyLayout<OpenTab>());

// Derived: all tabs across panes, active tab in focused pane
const paneGroups = useMemo(() => tree.groups(layout.root), [layout.root]);
const tabs = useMemo(() => paneGroups.flatMap(g => g.tabs), [paneGroups]);
const activeTabId = paneGroups.find(g => g.id === layout.focus)?.activeTabId ?? null;

// Mutations
const setTabs = useCallback((update) => setLayout(l => ({ ...l, root: tree.mapGroups(l.root, g => ({ ...g, tabs: update(g.tabs) })) }), []);
const addTab = useCallback((tab) => setLayout(l => tree.groups(l.root).some(g => g.tabs.some(t => t.path === tab.path)) ? l : { ...l, root: tree.mapGroups(l.root, g => g.id === l.focus ? { ...g, tabs: [...g.tabs, tab] } : g) }), []);
const setActiveTabId = useCallback((id) => setLayout(l => { const owner = tree.groups(l.root).find(g => g.tabs.some(t => t.id === id)); return owner ? { focus: owner.id, root: tree.mapGroups(l.root, g => g.id === owner.id ? { ...g, activeTabId: id } : g) } : l }), []);
```

### Per-Pane Rendering
```tsx
function renderNode(node) {
  if (node.type === "leaf") return <Pane group={node.group} />;
  return (
    <div style={{ display: "flex", flexDirection: node.direction, flex: 1, minWidth: 0, minHeight: 0 }}>
      {renderNode(node.primary)}
      {renderNode(node.secondary)}
    </div>
  );
}

function Pane({ group }) {
  const activeTab = group.tabs.find(t => t.id === group.activeTabId);
  return (
    <div className="scrinium-pane" onMouseDown={() => focusPane(group.id)} style={{ flex: 1, display: "flex", flexDirection: "column", border: /* highlight if focused */ }}>
      <TabStrip tabs={group.tabs} activeTabId={group.activeTabId} onTabClick={setActiveTabId} onTabClose={closeTab} />
      <EditorMount activeTab={activeTab} onChange={updateContent} />
    </div>
  );
}
```

---

## Editor Refs
Each pane has its own Monaco editor instance. Refs are tracked in a `Map<string, Editor>` keyed by group ID. A `useLayoutEffect` keeps `editorRef.current` pointing to the focused pane's editor for operations like `Ctrl+S`.

---

## Session & Workspace
- **Session restore**: On startup, persisted tabs are re-added via `addTab`; active tab restored via `setActiveTabId`.
- **Workspace switch**: `setLayout(tree.emptyLayout())` clears the entire tree.
- **Persistence**: Debounced save of `tabs.map(t => t.path)` + `activeTab?.path` to `settings.json` per workspace.

---

## Behavior Guarantees
1. **No duplicate tabs** — `addTab` checks `tree.groups(l.root).some(g => g.tabs.some(t => t.path === tab.path))`
2. **No split-brain** — All reads/writes go through `splitRoot` via `setLayout`
3. **Pane independence** — Each pane has its own tab strip, active tab, and editor instance
3. **Tab isolation** — Closing a tab in one pane doesn't affect other panes
4. **Empty pane cleanup** — `closePane` merges tabs into sibling and removes the branch

---

## Future Enhancements (Not Implemented)
- Drag-to-resize panes (`SplitHandle` from PR 7)
- `Ctrl+K Ctrl+Arrow` pane navigation (PR 9 chord design)
- Pane ratio persistence
- Drag-and-drop tabs between panes
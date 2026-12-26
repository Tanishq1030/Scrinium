import { useState } from "react";

export interface WorkspaceNode {
  name: string;
  path: string;
  type: "file" | "folder";
  children?: WorkspaceNode[];
  expanded?: boolean;
}

interface YggdrasilExplorerProps {
  nodes: WorkspaceNode[];
  activePath: string | null;
  dirtyPaths?: ReadonlySet<string>;
  onOpen: (path: string) => void;
  onContextMenu?: (
    event: React.MouseEvent<HTMLButtonElement>,
    node: WorkspaceNode
  ) => void;
  /** Called when a lazily loaded folder is expanded for the first time. */
  onLoadChildren?: (path: string) => void | Promise<void>;
}

export default function YggdrasilExplorer({
  nodes,
  activePath,
  dirtyPaths = new Set<string>(),
  onOpen,
  onContextMenu,
  onLoadChildren,
}: YggdrasilExplorerProps) {
  // Track explicit user toggles per folder. Folders without an override
  // follow `node.expanded` from the latest `nodes` prop, so refreshed
  // workspace trees stay in sync without resetting the user's own toggles.
  const [expandedOverrides, setExpandedOverrides] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
  const [loadingPaths, setLoadingPaths] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  function toggle(path: string, nextExpanded: boolean) {
    setExpandedOverrides((previous) => {
      const next = new Map(previous);
      next.set(path, nextExpanded);
      return next;
    });
  }

  async function handleFolderClick(path: string, nextExpanded: boolean) {
    if (nextExpanded && loadingPaths.has(path)) return;
    toggle(path, nextExpanded);
    if (!nextExpanded || !onLoadChildren) return;
    setLoadingPaths((previous) => new Set(previous).add(path));
    try {
      await onLoadChildren(path);
    } catch {
      // Leave the folder collapsed so the user can retry the lazy load.
      toggle(path, false);
    } finally {
      setLoadingPaths((previous) => {
        const next = new Set(previous);
        next.delete(path);
        return next;
      });
    }
  }

  function renderNodes(items: WorkspaceNode[], depth = 0) {
    return (
      <ul
        role="group"
        className="yggdrasil-children"
        style={{
          margin: 0,
          padding: 0,
          paddingLeft: depth === 0 ? 0 : 17,
          listStyle: "none",
          borderLeft:
            depth === 0 ? "none" : "1px solid var(--ide-border)",
          marginLeft: depth === 0 ? 0 : 10,
        }}
      >
        {items.map((node) => {
          const isFolder = node.type === "folder";
          const isExpanded =
            expandedOverrides.get(node.path) ?? Boolean(node.expanded);
          const isActive = activePath === node.path;
          const isDirty = dirtyPaths.has(node.path);
          const isLoading = loadingPaths.has(node.path);

          return (
            <li
              key={node.path}
              role="treeitem"
              aria-expanded={isFolder ? isExpanded : undefined}
              aria-selected={isActive}
            >
              <button
                type="button"
                className="yggdrasil-node"
                data-active={isActive}
                data-kind={node.type}
                onClick={() => {
                  if (isFolder) {
                    if (isLoading) return;
                    // Lazy folders have `children === undefined`; expanding
                    // triggers onLoadChildren so the host can fetch them.
                    if (node.children == null && onLoadChildren) {
                      void handleFolderClick(node.path, true);
                    } else {
                      toggle(node.path, !isExpanded);
                    }
                  } else {
                    onOpen(node.path);
                  }
                }}
                onContextMenu={(event) =>
                  onContextMenu?.(event, node)
                }
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  minHeight: 29,
                  padding: "4px 7px",
                  border: "none",
                  borderRadius: 4,
                  background: isActive
                    ? "var(--ide-active)"
                    : "transparent",
                  color: "var(--ide-text)",
                  textAlign: "left",
                  cursor: "pointer",
                  font: "inherit",
                  fontSize: 12,
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 13,
                    flexShrink: 0,
                    color: "var(--ide-muted)",
                    textAlign: "center",
                  }}
                >
                  {isFolder
                    ? isLoading
                      ? "…"
                      : isExpanded
                        ? "−"
                        : "+"
                    : "·"}
                </span>

                <span
                  aria-hidden="true"
                  style={{
                    color: isFolder
                      ? "var(--ide-accent)"
                      : "var(--ide-muted)",
                    fontSize: 13,
                  }}
                >
                  {isFolder
                    ? isExpanded
                      ? "♧"
                      : "♧"
                    : "◇"}
                </span>

                <span style={{ flex: 1, minWidth: 0 }}>
                  {node.name}
                </span>

                {isDirty && (
                  <span
                    title="Unsaved changes"
                    aria-label="Unsaved changes"
                    style={{ color: "var(--ide-accent)" }}
                  >
                    ●
                  </span>
                )}
              </button>

              {isFolder &&
                isExpanded &&
                node.children &&
                node.children.length > 0 &&
                renderNodes(node.children, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="yggdrasil-explorer">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 9,
          padding: "9px 8px",
          color: "var(--ide-text)",
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        <span aria-hidden="true" style={{ color: "var(--ide-accent)" }}>
          ᛉ
        </span>
        WORKSPACE
      </div>

      <div
        role="tree"
        aria-label="Workspace files"
        style={{ padding: "4px 6px" }}
      >
        {renderNodes(nodes)}
      </div>
    </div>
  );
}

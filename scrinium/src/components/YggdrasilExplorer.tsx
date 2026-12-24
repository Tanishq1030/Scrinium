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
}

export default function YggdrasilExplorer({
  nodes,
  activePath,
  dirtyPaths = new Set<string>(),
  onOpen,
  onContextMenu,
}: YggdrasilExplorerProps) {
  // Track explicit user toggles per folder. Folders without an override
  // follow `node.expanded` from the latest `nodes` prop, so refreshed
  // workspace trees stay in sync without resetting the user's own toggles.
  const [expandedOverrides, setExpandedOverrides] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());

  function toggle(path: string, nextExpanded: boolean) {
    setExpandedOverrides((previous) => {
      const next = new Map(previous);
      next.set(path, nextExpanded);
      return next;
    });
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
                    toggle(node.path, !isExpanded);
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
                    ? isExpanded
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

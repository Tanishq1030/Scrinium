export interface Group<T> { id: string; tabs: T[]; activeTabId: string | null }
export type Direction = "row" | "column";
export type Node<T> =
  | { type: "leaf"; group: Group<T> }
  | { type: "branch"; id: string; direction: Direction; primary: Node<T>; secondary: Node<T> };
export interface Layout<T> { root: Node<T>; focus: string }

const leaf = <T,>(): Node<T> => ({ type: "leaf", group: { id: crypto.randomUUID(), tabs: [], activeTabId: null } });
export const emptyLayout = <T,>(): Layout<T> => {
  const root = leaf<T>() as Extract<Node<T>, { type: "leaf" }>;
  return { root, focus: root.group.id };
};
export const groups = <T,>(n: Node<T>): Group<T>[] =>
  n.type === "leaf" ? [n.group] : [...groups(n.primary), ...groups(n.secondary)];
export const mapGroups = <T,>(n: Node<T>, f: (g: Group<T>) => Group<T>): Node<T> =>
  n.type === "leaf"
    ? { ...n, group: f(n.group) }
    : { ...n, primary: mapGroups(n.primary, f), secondary: mapGroups(n.secondary, f) };

export function split<T>(l: Layout<T>, direction: Direction): Layout<T> {
  const added = leaf<T>() as Extract<Node<T>, { type: "leaf" }>;
  const walk = (n: Node<T>): Node<T> =>
    n.type === "branch"
      ? { ...n, primary: walk(n.primary), secondary: walk(n.secondary) }
      : n.group.id === l.focus
        ? { type: "branch", id: crypto.randomUUID(), direction, primary: n, secondary: added }
        : n;
  return { root: walk(l.root), focus: added.group.id };
}

/** Close the focused pane. Its tabs move to the neighbour, so nothing is lost. */
export function closePane<T>(l: Layout<T>): Layout<T> {
  const walk = (n: Node<T>): { node: Node<T>; focus?: string } => {
    if (n.type === "leaf") return { node: n };
    for (const [side, other] of [[n.primary, n.secondary], [n.secondary, n.primary]]) {
      if (side.type === "leaf" && side.group.id === l.focus) {
        const target = groups(other)[0];
        const node = mapGroups(other, (g) =>
          g.id === target.id
            ? { ...g, tabs: [...g.tabs, ...side.group.tabs], activeTabId: g.activeTabId ?? side.group.activeTabId }
            : g
        );
        return { node, focus: target.id };
      }
    }
    const a = walk(n.primary);
    const b = walk(n.secondary);
    return { node: { ...n, primary: a.node, secondary: b.node }, focus: a.focus ?? b.focus };
  };
  const result = walk(l.root);
  return result.focus ? { root: result.node, focus: result.focus } : l;
}

export interface SectorNode {
  name: string;
  children?: string[];
}

export const SECTOR_TREE_SOURCE: "free" | "ifind" = "free";

export const SECTOR_TREE: SectorNode[] = [];

export function flattenSectors(): string[] {
  const out: string[] = [];
  for (const n of SECTOR_TREE) {
    out.push(n.name);
    if (n.children) out.push(...n.children);
  }
  return Array.from(new Set(out));
}

export function parentOf(sector: string): string | null {
  for (const n of SECTOR_TREE) {
    if (n.children?.includes(sector)) return n.name;
  }
  return null;
}

export function treeStats() {
  const lv1 = SECTOR_TREE.length;
  const lv2 = SECTOR_TREE.reduce((s, n) => s + (n.children?.length ?? 0), 0);
  return { lv1, lv2 };
}

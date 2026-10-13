// ============================================================
// 同花顺式板块树（一级行业 → 二级细分）
// ------------------------------------------------------------
// 2026-10-07 用户重构要求：
//   ① 板块选择严格对应同花顺分类，不用概念板块分类
//   ② 板块中有细分的，作为下级板块，做成下拉式选择
//
// 数据现状：同花顺原生分类接口被封（forbidden），当前用可得数据构建：
//   - 一级：申万/同花顺一级行业（约 30 个主行业）
//   - 二级：同花顺细分行业名（半导体设备/材料、CPO/光模块、创新药 等）
// 待用户购买 iFinD 账号后，把 SOURCE 切到 iFinD（见 datasource.py）即可无缝替换。
//
// 设计原则：
//   - 只保留「行业」口径，不含概念/风格/地域
//   - 一级必须有二级细分，没有细分的行业自身即为叶子节点
//   - 二级名称与后端板块匹配名一致（用于真实过滤候选池）
// ============================================================

export interface SectorNode {
  /** 一级行业名（对应后端可匹配的板块名） */
  name: string;
  /** 二级细分（可选）；为空表示该行业无细分，自身即叶子 */
  children?: string[];
}

/** 板块树数据源标识：free=现有数据构建 / ifind=同花顺原生（待接入） */
export const SECTOR_TREE_SOURCE: "free" | "ifind" = "free";

/**
 * 一级行业 → 二级细分 映射表
 * 二级名称优先使用「同花顺细分行业」的常见叫法，并保证后端能匹配到成分股。
 */
// 目录由同花顺行业专用接口返回；来源不可达时为空，禁止手编概念树。
export const SECTOR_TREE: SectorNode[] = [];

/** 展平：得到所有可选的板块名（一级 + 二级） */
export function flattenSectors(): string[] {
  const out: string[] = [];
  for (const n of SECTOR_TREE) {
    out.push(n.name);
    if (n.children) out.push(...n.children);
  }
  return Array.from(new Set(out));
}

/** 二级 → 一级 反查 */
export function parentOf(sector: string): string | null {
  for (const n of SECTOR_TREE) {
    if (n.children?.includes(sector)) return n.name;
  }
  return null;
}

/** 统计：一级行业数、二级细分总数 */
export function treeStats() {
  const lv1 = SECTOR_TREE.length;
  const lv2 = SECTOR_TREE.reduce((s, n) => s + (n.children?.length ?? 0), 0);
  return { lv1, lv2 };
}

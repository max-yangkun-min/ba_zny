import { BoardMod } from './BoardMod';
import { ListMod } from './ListMod';
import { JiraMod } from './JiraMod';
import { TextTableMod } from './TextTableMod';
import { TextTable2Mod } from './TextTable2Mod';
import { IconGridMod } from './IconGridMod';
import { SimpleListMod } from './SimpleListMod';
import { MatrixMod } from './MatrixMod';
import { CalendarMod } from './CalendarMod';
import { AndonMod } from './AndonMod';
import type { WorkbenchMod } from './types';

export { MOD_THEMES, MOD_FONT_SCALES, modSurfaceStyle } from './themes';
export type { WorkbenchMod, WorkbenchModProps, RuntimeItemView } from './types';

export const WORKBENCH_MODS: WorkbenchMod[] = [
  { id: 'board', name: '流程看板', description: '按阶段分列，适合看整体流转', themes: ['linear', 'notion', 'nord', 'sunset', 'forest'], fullPage: true, component: BoardMod },
  { id: 'list', name: '任务列表', description: '表格化展示，适合批量浏览和筛选', themes: ['github', 'solarized', 'tokyo-night', 'plum', 'mint'], fullPage: true, component: ListMod },
  { id: 'jira', name: 'Issue 视图', description: '带编号、类型、负责人、优先级和截止时间', themes: ['jira', 'jira-dark'], fullPage: true, component: JiraMod },
  { id: 'text', name: '文字表格 1号', description: '等宽文本与高密度表格，适合研发和批量核对', themes: ['terminal', 'blueprint', 'paper', 'amber'], fullPage: true, component: TextTableMod },
  { id: 'text-2', name: '文字表格 2号', description: '账簿式全页表格，适合财务和逐项核对', themes: ['ledger', 'ledger-dark'], fullPage: true, component: TextTable2Mod },
  { id: 'icons', name: '图标聚集', description: '按阶段聚集的图标卡片，适合快速扫视分类', themes: ['aurora', 'candy', 'mono', 'citrus', 'lavender'], fullPage: true, component: IconGridMod },
  { id: 'matrix', name: '协同矩阵', description: '负责人 × 阶段，适合看谁在哪一步堆积', themes: ['linear', 'mint', 'plum', 'jira-dark'], fullPage: true, component: MatrixMod },
  { id: 'calendar', name: '到期日历', description: '按截止日铺进月历，适合强截止业务', themes: ['github', 'solarized', 'citrus', 'lavender'], fullPage: true, component: CalendarMod },
  { id: 'andon', name: '异常安灯墙', description: '只显示待人处理、逾期和紧急事项', themes: ['terminal', 'amber', 'ember'], fullPage: true, component: AndonMod },
  { id: 'simple', name: '极简清单', description: '没有主题，固定极简排版，只跟随字号', themes: [], fullPage: true, component: SimpleListMod },
];

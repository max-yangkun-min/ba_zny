import type { CSSProperties } from 'react';

export interface ModTheme {
  id: string;
  name: string;
  description: string;
  colors: {
    bg: string;
    surface: string;
    text: string;
    muted: string;
    border: string;
    primary: string;
    primarySoft: string;
    accent: string;
    head: string;
    hover: string;
    statusSelfBg: string;
    statusSelfText: string;
    statusExternalBg: string;
    statusExternalText: string;
    statusAgentBg: string;
    statusAgentText: string;
  };
}

/** 专业产品/编辑器配色，Mod 只引用自己声明支持的主题。 */
export const MOD_THEMES: ModTheme[] = [
  {
    id: 'linear', name: 'Linear', description: 'Linear 风格的石墨灰与靛蓝，克制、适合流程',
    colors: { bg: '#f7f8fa', surface: '#ffffff', text: '#1f2328', muted: '#6b7280', border: '#e4e7ec', primary: '#5e6ad2', primarySoft: '#eef0ff', accent: '#7c85e8', head: '#f8f9fb', hover: '#f4f6ff', statusSelfBg: '#fff4d6', statusSelfText: '#8a6600', statusExternalBg: '#eaf2ff', statusExternalText: '#2f5f9e', statusAgentBg: '#eef0ff', statusAgentText: '#4a54b8' },
  },
  {
    id: 'notion', name: 'Notion', description: 'Notion 的暖白纸感和黑色文字，安静、适合长内容',
    colors: { bg: '#f7f7f5', surface: '#ffffff', text: '#37352f', muted: '#787774', border: '#e9e9e7', primary: '#2383e2', primarySoft: '#e7f1fb', accent: '#4a9fe8', head: '#fbfbfa', hover: '#f5f6f8', statusSelfBg: '#fdf3d7', statusSelfText: '#8a6500', statusExternalBg: '#e8f3fb', statusExternalText: '#2d658c', statusAgentBg: '#e7f1fb', statusAgentText: '#1f6fa8' },
  },
  {
    id: 'github', name: 'GitHub', description: 'GitHub Primer 的冷灰与蓝色，清晰、适合高密度列表',
    colors: { bg: '#f6f8fa', surface: '#ffffff', text: '#1f2328', muted: '#656d76', border: '#d0d7de', primary: '#0969da', primarySoft: '#ddf4ff', accent: '#218bff', head: '#f6f8fa', hover: '#f3f7fd', statusSelfBg: '#fff8c5', statusSelfText: '#7d4e00', statusExternalBg: '#ddf4ff', statusExternalText: '#0550ae', statusAgentBg: '#ddf4ff', statusAgentText: '#0969da' },
  },
  {
    id: 'jira', name: 'Jira', description: 'Atlassian 的深蓝与浅灰，标准 Issue 工作台',
    colors: { bg: '#f7f8f9', surface: '#ffffff', text: '#172b4d', muted: '#6b778c', border: '#dfe1e6', primary: '#0052cc', primarySoft: '#deebff', accent: '#2684ff', head: '#f4f5f7', hover: '#f1f6ff', statusSelfBg: '#fff0b3', statusSelfText: '#7f5f01', statusExternalBg: '#deebff', statusExternalText: '#0747a6', statusAgentBg: '#deebff', statusAgentText: '#0052cc' },
  },
  {
    id: 'solarized', name: 'Solarized', description: 'Solarized Light 的低饱和暖色，适合长时间阅读',
    colors: { bg: '#fdf6e3', surface: '#fffaf0', text: '#586e75', muted: '#93a1a1', border: '#eee8d5', primary: '#268bd2', primarySoft: '#e8f1f5', accent: '#2aa198', head: '#f7f1df', hover: '#f8f3e6', statusSelfBg: '#f5e6b8', statusSelfText: '#7a5c00', statusExternalBg: '#e4f0f2', statusExternalText: '#25717a', statusAgentBg: '#e8f1f5', statusAgentText: '#2076a8' },
  },
  {
    id: 'nord', name: 'Nord', description: 'Nord 的极夜蓝灰，适合大屏和低亮度环境',
    colors: { bg: '#2e3440', surface: '#3b4252', text: '#eceff4', muted: '#a3abb8', border: '#4c566a', primary: '#88c0d0', primarySoft: '#434c5e', accent: '#81a1c1', head: '#353c4a', hover: '#434c5e', statusSelfBg: '#4a4028', statusSelfText: '#ebcb8b', statusExternalBg: '#2f4353', statusExternalText: '#8fbcbb', statusAgentBg: '#434c5e', statusAgentText: '#88c0d0' },
  },
  {
    id: 'tokyo-night', name: 'Tokyo Night', description: 'Tokyo Night 的深蓝紫与霓虹强调色，适合研发团队',
    colors: { bg: '#1a1b26', surface: '#24283b', text: '#c0caf5', muted: '#7f8bb5', border: '#3b4261', primary: '#7aa2f7', primarySoft: '#2f3549', accent: '#bb9af7', head: '#1f2335', hover: '#2a2e42', statusSelfBg: '#3b311b', statusSelfText: '#e0af68', statusExternalBg: '#1d344a', statusExternalText: '#7dcfff', statusAgentBg: '#2f3549', statusAgentText: '#7aa2f7' },
  },
  {
    id: 'ledger', name: 'Ledger', description: '账簿绿线与米白纸张，适合财务和核对场景',
    colors: { bg: '#f5f1e6', surface: '#fffdf6', text: '#28352f', muted: '#7d877a', border: '#d9d3c0', primary: '#2f6b4f', primarySoft: '#e7efe8', accent: '#8a9a5b', head: '#f5f2e8', hover: '#faf7ed', statusSelfBg: '#f3e4b8', statusSelfText: '#755b13', statusExternalBg: '#e5efed', statusExternalText: '#3d6f68', statusAgentBg: '#e7efe8', statusAgentText: '#2f6b4f' },
  },
  {
    id: 'terminal', name: 'Terminal', description: '终端绿黑配色，适合纯文本和研发列表',
    colors: { bg: '#07110d', surface: '#0d1a14', text: '#d7ffe9', muted: '#74a58d', border: '#1e3a2c', primary: '#43d17a', primarySoft: '#123323', accent: '#8ef0b7', head: '#0a1510', hover: '#12251b', statusSelfBg: '#2d2a12', statusSelfText: '#e7d56a', statusExternalBg: '#0e2d2e', statusExternalText: '#7ee7e1', statusAgentBg: '#123323', statusAgentText: '#78e6a7' },
  },
  {
    id: 'blueprint', name: 'Blueprint', description: '工程蓝图配色，清晰的技术文档感',
    colors: { bg: '#eef4fb', surface: '#ffffff', text: '#17324d', muted: '#5d788f', border: '#c9d9e8', primary: '#1f6fb2', primarySoft: '#e2effa', accent: '#3d8bcc', head: '#f3f8fd', hover: '#f1f7fd', statusSelfBg: '#fff1c9', statusSelfText: '#7f5b00', statusExternalBg: '#e2f1fb', statusExternalText: '#2b638c', statusAgentBg: '#e2effa', statusAgentText: '#1f6fb2' },
  },
  {
    id: 'paper', name: 'Paper', description: '纸张与墨水的暖色，适合文字阅读',
    colors: { bg: '#f4f0e6', surface: '#fffdf7', text: '#3d352a', muted: '#8a7d69', border: '#ddd2bf', primary: '#8b5e34', primarySoft: '#f1e7d8', accent: '#b07a45', head: '#f8f3e9', hover: '#faf5ec', statusSelfBg: '#f3e2bd', statusSelfText: '#765312', statusExternalBg: '#e6edf0', statusExternalText: '#476672', statusAgentBg: '#f1e7d8', statusAgentText: '#8b5e34' },
  },
  {
    id: 'aurora', name: 'Aurora', description: '极光青紫，适合图标和分类浏览',
    colors: { bg: '#0d1117', surface: '#161b26', text: '#e6edf3', muted: '#8b98a8', border: '#2a3140', primary: '#7ee787', primarySoft: '#1d3327', accent: '#79c0ff', head: '#111722', hover: '#1b2330', statusSelfBg: '#3a3116', statusSelfText: '#e9d57e', statusExternalBg: '#152e46', statusExternalText: '#79c0ff', statusAgentBg: '#1d3327', statusAgentText: '#7ee787' },
  },
  {
    id: 'candy', name: 'Candy', description: '柔和粉蓝糖果色，轻松、适合个人任务',
    colors: { bg: '#fff5fa', surface: '#ffffff', text: '#3a2a33', muted: '#8a7280', border: '#f0d9e5', primary: '#d9468b', primarySoft: '#ffe3f1', accent: '#7c6cf0', head: '#fff9fc', hover: '#fff0f8', statusSelfBg: '#fff1c9', statusSelfText: '#8a6200', statusExternalBg: '#ece8ff', statusExternalText: '#5843b3', statusAgentBg: '#ffe3f1', statusAgentText: '#b22f6d' },
  },
  {
    id: 'mono', name: 'Mono', description: '黑白灰的极简配色，突出结构本身',
    colors: { bg: '#f4f4f5', surface: '#ffffff', text: '#18181b', muted: '#71717a', border: '#e4e4e7', primary: '#27272a', primarySoft: '#f4f4f5', accent: '#52525b', head: '#fafafa', hover: '#f7f7f8', statusSelfBg: '#fef3c7', statusSelfText: '#854d0e', statusExternalBg: '#e4e4e7', statusExternalText: '#3f3f46', statusAgentBg: '#f4f4f5', statusAgentText: '#27272a' },
  },
  {
    id: 'cyber', name: 'Cyber', description: '霓虹青与品红，赛博感立体卡片',
    colors: { bg: '#070b14', surface: '#0d1424', text: '#dbeafe', muted: '#7b8ca8', border: '#1c2b45', primary: '#00e5ff', primarySoft: '#0b2b36', accent: '#ff3ec8', head: '#0a101b', hover: '#111b2d', statusSelfBg: '#3b2a13', statusSelfText: '#ffd166', statusExternalBg: '#0d2e3a', statusExternalText: '#00e5ff', statusAgentBg: '#0b2b36', statusAgentText: '#7afcff' },
  },
  {
    id: 'vapor', name: 'Vapor', description: '紫粉蒸汽波，适合展示型大屏',
    colors: { bg: '#1a1026', surface: '#241433', text: '#f5e9ff', muted: '#b09ac8', border: '#3f2854', primary: '#ff6ad5', primarySoft: '#3a1a45', accent: '#7afcff', head: '#1f1230', hover: '#2d1a40', statusSelfBg: '#43301b', statusSelfText: '#ffd166', statusExternalBg: '#2b1740', statusExternalText: '#7afcff', statusAgentBg: '#3a1a45', statusAgentText: '#ff9ee5' },
  },
  {
    id: 'glass', name: 'Glass', description: '轻盈的玻璃蓝紫，浅色立体卡片',
    colors: { bg: '#eef3ff', surface: '#ffffff', text: '#1e2a4a', muted: '#6b7a99', border: '#d9e2f4', primary: '#5b6cff', primarySoft: '#e9edff', accent: '#a78bfa', head: '#f4f7ff', hover: '#f2f5ff', statusSelfBg: '#fff3ce', statusSelfText: '#7a5900', statusExternalBg: '#e8ecff', statusExternalText: '#4052c4', statusAgentBg: '#e9edff', statusAgentText: '#4353d9' },
  },
  {
    id: 'sunset', name: 'Sunset', description: '暖橙与珊瑚红，适合强调截止和推进',
    colors: { bg: '#fff7f2', surface: '#ffffff', text: '#3b2720', muted: '#8b7568', border: '#f0d9ce', primary: '#e05d38', primarySoft: '#fff0e9', accent: '#f2a65a', head: '#fff9f5', hover: '#fff4ee', statusSelfBg: '#fff0c7', statusSelfText: '#875d00', statusExternalBg: '#ffeadf', statusExternalText: '#91452b', statusAgentBg: '#fff0e9', statusAgentText: '#c14f2d' },
  },
  {
    id: 'forest', name: 'Forest', description: '森林绿与苔藓黄，安静、适合长期运行',
    colors: { bg: '#f3f7f2', surface: '#ffffff', text: '#1f3328', muted: '#6f8275', border: '#d7e3d8', primary: '#2f7d4f', primarySoft: '#e7f2ea', accent: '#7aa55a', head: '#f7faf6', hover: '#eff7f1', statusSelfBg: '#f3e8bd', statusSelfText: '#725a10', statusExternalBg: '#e5f0ea', statusExternalText: '#3b7156', statusAgentBg: '#e7f2ea', statusAgentText: '#2f7d4f' },
  },
  {
    id: 'plum', name: 'Plum', description: '灰紫与梅子色，适合内容和运营团队',
    colors: { bg: '#faf6fb', surface: '#ffffff', text: '#34253d', muted: '#82718b', border: '#e7daed', primary: '#7b4b9e', primarySoft: '#f2e8f8', accent: '#c084d8', head: '#fcf8fd', hover: '#f8f1fb', statusSelfBg: '#f5e6bd', statusSelfText: '#785a13', statusExternalBg: '#f0e8f7', statusExternalText: '#68478a', statusAgentBg: '#f2e8f8', statusAgentText: '#7b4b9e' },
  },
  {
    id: 'mint', name: 'Mint', description: '清爽薄荷绿与青色，适合服务台和批处理',
    colors: { bg: '#f4fbf9', surface: '#ffffff', text: '#1d3530', muted: '#6b827c', border: '#d6ebe5', primary: '#218b78', primarySoft: '#e3f6f0', accent: '#58c4a4', head: '#f7fdfa', hover: '#eefaf6', statusSelfBg: '#fff0c9', statusSelfText: '#80600b', statusExternalBg: '#e2f4f3', statusExternalText: '#2f6e69', statusAgentBg: '#e3f6f0', statusAgentText: '#218b78' },
  },
  {
    id: 'jira-dark', name: 'Jira Dark', description: 'Atlassian 深色，夜间专注的 Issue 视图',
    colors: { bg: '#1d2125', surface: '#22272b', text: '#dee4ea', muted: '#9fadbc', border: '#39424a', primary: '#579dff', primarySoft: '#1c2b41', accent: '#85b8ff', head: '#1d2125', hover: '#282e33', statusSelfBg: '#3d2e0c', statusSelfText: '#f5d06f', statusExternalBg: '#1c2b41', statusExternalText: '#85b8ff', statusAgentBg: '#1c2b41', statusAgentText: '#579dff' },
  },
  {
    id: 'amber', name: 'Amber', description: '琥珀色终端，适合日志和逐行核对',
    colors: { bg: '#1c1408', surface: '#241a0b', text: '#ffe7b0', muted: '#b39a6b', border: '#4a3618', primary: '#ffb000', primarySoft: '#3a2a0c', accent: '#ffd166', head: '#20170a', hover: '#2d210e', statusSelfBg: '#3d2d08', statusSelfText: '#ffd166', statusExternalBg: '#3a2a0c', statusExternalText: '#ffcf80', statusAgentBg: '#3a2a0c', statusAgentText: '#ffc24d' },
  },
  {
    id: 'ledger-dark', name: 'Ledger Dark', description: '墨绿账簿的夜间版本',
    colors: { bg: '#171b18', surface: '#1e241f', text: '#dbe8df', muted: '#8fa397', border: '#35443a', primary: '#7bc89a', primarySoft: '#233a2c', accent: '#b6d7a8', head: '#1a1f1b', hover: '#232c26', statusSelfBg: '#3a3216', statusSelfText: '#e5d47b', statusExternalBg: '#1f3530', statusExternalText: '#9ed7c6', statusAgentBg: '#233a2c', statusAgentText: '#8ed9a9' },
  },
  {
    id: 'citrus', name: 'Citrus', description: '橙黄与草绿，明快、适合个人任务',
    colors: { bg: '#fffaf0', surface: '#ffffff', text: '#3d2e14', muted: '#8a7859', border: '#f0e1bd', primary: '#e08a00', primarySoft: '#fff0d0', accent: '#5cbf60', head: '#fffdf7', hover: '#fff8e8', statusSelfBg: '#ffe9b3', statusSelfText: '#7a5600', statusExternalBg: '#e8f5e8', statusExternalText: '#357a39', statusAgentBg: '#fff0d0', statusAgentText: '#a56700' },
  },
  {
    id: 'lavender', name: 'Lavender', description: '薰衣草紫与粉色，柔和但不失层次',
    colors: { bg: '#f8f5ff', surface: '#ffffff', text: '#2e2545', muted: '#7d7395', border: '#e4dcf5', primary: '#7657d6', primarySoft: '#eee8ff', accent: '#c084fc', head: '#fbf9ff', hover: '#f5f0ff', statusSelfBg: '#fbebc5', statusSelfText: '#765a15', statusExternalBg: '#f2eaff', statusExternalText: '#6245a8', statusAgentBg: '#eee8ff', statusAgentText: '#7657d6' },
  },
  {
    id: 'synthwave', name: 'Synthwave', description: '粉紫与青蓝的霓虹夜色，展示型大屏',
    colors: { bg: '#10081c', surface: '#1b102b', text: '#f6e8ff', muted: '#a98bc4', border: '#452a63', primary: '#f472b6', primarySoft: '#35164a', accent: '#22d3ee', head: '#160c24', hover: '#241434', statusSelfBg: '#3c2410', statusSelfText: '#f8c76b', statusExternalBg: '#123643', statusExternalText: '#67e8f9', statusAgentBg: '#35164a', statusAgentText: '#f9a8d4' },
  },
  {
    id: 'ember', name: 'Ember', description: '炭黑与熔岩橙，强烈的舞台感',
    colors: { bg: '#120b09', surface: '#1e1210', text: '#ffe9df', muted: '#b08c7d', border: '#45261e', primary: '#ff6b35', primarySoft: '#3a1b14', accent: '#ffb703', head: '#170e0b', hover: '#2a1813', statusSelfBg: '#3e2c0b', statusSelfText: '#ffd166', statusExternalBg: '#3a1b14', statusExternalText: '#ffb38a', statusAgentBg: '#3a1b14', statusAgentText: '#ff8b5c' },
  },
];

export const MOD_FONT_SCALES = [
  { id: 'xs', name: '特小', base: '11px', title: '12px', small: '9.5px', key: '9.5px' },
  { id: 'sm', name: '小', base: '12px', title: '13px', small: '10.5px', key: '10.5px' },
  { id: 'md', name: '偏小', base: '13px', title: '14px', small: '11px', key: '11px' },
  { id: 'base', name: '标准', base: '14px', title: '15px', small: '12px', key: '12px' },
  { id: 'lg', name: '偏大', base: '15px', title: '16px', small: '13px', key: '13px' },
  { id: 'xl', name: '大', base: '16px', title: '17px', small: '14px', key: '14px' },
  { id: '2xl', name: '特大', base: '17.5px', title: '18.5px', small: '15px', key: '15px' },
  { id: '3xl', name: '超大', base: '19px', title: '20px', small: '16.5px', key: '16.5px' },
] as const;

export function modSurfaceStyle(themeId: string, fontScale: string): CSSProperties {
  const theme = MOD_THEMES.find(item => item.id === themeId) ?? MOD_THEMES[0]!;
  const scale = MOD_FONT_SCALES.find(item => item.id === fontScale) ?? MOD_FONT_SCALES[3];
  const c = theme.colors;
  return {
    '--mod-bg': c.bg,
    '--mod-surface': c.surface,
    '--mod-text': c.text,
    '--mod-muted': c.muted,
    '--mod-border': c.border,
    '--mod-primary': c.primary,
    '--mod-primary-soft': c.primarySoft,
    '--mod-accent': c.accent,
    '--mod-head': c.head,
    '--mod-hover': c.hover,
    '--mod-status-self-bg': c.statusSelfBg,
    '--mod-status-self-text': c.statusSelfText,
    '--mod-status-external-bg': c.statusExternalBg,
    '--mod-status-external-text': c.statusExternalText,
    '--mod-status-agent-bg': c.statusAgentBg,
    '--mod-status-agent-text': c.statusAgentText,
    '--mod-font-size': scale.base,
    '--mod-title-size': scale.title,
    '--mod-small-size': scale.small,
    '--mod-key-size': scale.key,
    '--mod-radius': '10px',
    // 兼容看板现有全局变量。
    '--line': c.border,
    '--ink': c.text,
    '--ink2': c.text,
    '--mute': c.muted,
    '--panel2': c.head,
    '--agent': c.primary,
    '--agent-soft': c.primarySoft,
    '--you-soft': c.statusSelfBg,
  } as CSSProperties;
}

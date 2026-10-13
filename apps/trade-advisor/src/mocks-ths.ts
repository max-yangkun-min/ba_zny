// 同花顺板块字典（精简版 - 行业 / 概念 / 风格 / 地域）
// 数据来源：同花顺板块分类（行业 + 概念 + 风格 + 地域）
// 用途：在分析、筛选、News 影响分析中作为"按板块批量"的板块选择池

export interface TonghuashunSector {
  code: string;
  name: string;
  category: "industry" | "concept" | "style" | "region";
  parent?: string;
}

// === 同花顺行业板块（一级 + 二级） ===
export const THS_INDUSTRY: TonghuashunSector[] = [
  // 农林牧渔
  { code: "THS-A01", name: "农林牧渔", category: "industry" },
  { code: "THS-A0101", name: "种植业与农产品加工", category: "industry", parent: "农林牧渔" },
  { code: "THS-A0102", name: "畜牧业与饲料", category: "industry", parent: "农林牧渔" },
  { code: "THS-A0103", name: "渔业与林业", category: "industry", parent: "农林牧渔" },

  // 基础化工
  { code: "THS-B01", name: "基础化工", category: "industry" },
  { code: "THS-B0101", name: "化学原料", category: "industry", parent: "基础化工" },
  { code: "THS-B0102", name: "化学制品", category: "industry", parent: "基础化工" },
  { code: "THS-B0103", name: "化学纤维", category: "industry", parent: "基础化工" },
  { code: "THS-B0104", name: "农用化工", category: "industry", parent: "基础化工" },

  // 钢铁
  { code: "THS-C01", name: "钢铁", category: "industry" },
  { code: "THS-C0101", name: "普钢", category: "industry", parent: "钢铁" },
  { code: "THS-C0102", name: "特钢", category: "industry", parent: "钢铁" },

  // 有色金属
  { code: "THS-C02", name: "有色金属", category: "industry" },
  { code: "THS-C0201", name: "黄金", category: "industry", parent: "有色金属" },
  { code: "THS-C0202", name: "铜", category: "industry", parent: "有色金属" },
  { code: "THS-C0203", name: "铝", category: "industry", parent: "有色金属" },
  { code: "THS-C0204", name: "锂电材料", category: "industry", parent: "有色金属" },

  // 电子
  { code: "THS-D01", name: "电子", category: "industry" },
  { code: "THS-D0101", name: "半导体", category: "industry", parent: "电子" },
  { code: "THS-D0102", name: "消费电子", category: "industry", parent: "电子" },
  { code: "THS-D0103", name: "元件", category: "industry", parent: "电子" },
  { code: "THS-D0104", name: "光学光电子", category: "industry", parent: "电子" },
  { code: "THS-D0105", name: "其他电子", category: "industry", parent: "电子" },

  // 家用电器
  { code: "THS-D02", name: "家用电器", category: "industry" },
  { code: "THS-D0201", name: "白色家电", category: "industry", parent: "家用电器" },
  { code: "THS-D0202", name: "黑色家电", category: "industry", parent: "家用电器" },
  { code: "THS-D0203", name: "小家电", category: "industry", parent: "家用电器" },

  // 食品饮料
  { code: "THS-D03", name: "食品饮料", category: "industry" },
  { code: "THS-D0301", name: "白酒", category: "industry", parent: "食品饮料" },
  { code: "THS-D0302", name: "饮料乳品", category: "industry", parent: "食品饮料" },
  { code: "THS-D0303", name: "食品加工", category: "industry", parent: "食品饮料" },
  { code: "THS-D0304", name: "调味品", category: "industry", parent: "食品饮料" },

  // 纺织服饰
  { code: "THS-D04", name: "纺织服饰", category: "industry" },
  { code: "THS-D05", name: "轻工制造", category: "industry" },
  { code: "THS-D0501", name: "家居用品", category: "industry", parent: "轻工制造" },
  { code: "THS-D0502", name: "造纸", category: "industry", parent: "轻工制造" },

  // 医药生物
  { code: "THS-E01", name: "医药生物", category: "industry" },
  { code: "THS-E0101", name: "化学制药", category: "industry", parent: "医药生物" },
  { code: "THS-E0102", name: "中药", category: "industry", parent: "医药生物" },
  { code: "THS-E0103", name: "生物制品", category: "industry", parent: "医药生物" },
  { code: "THS-E0104", name: "医疗器械", category: "industry", parent: "医药生物" },
  { code: "THS-E0105", name: "医疗服务", category: "industry", parent: "医药生物" },
  { code: "THS-E0106", name: "医药商业", category: "industry", parent: "医药生物" },

  // 公用事业
  { code: "THS-F01", name: "公用事业", category: "industry" },
  { code: "THS-F0101", name: "电力", category: "industry", parent: "公用事业" },
  { code: "THS-F0102", name: "燃气", category: "industry", parent: "公用事业" },
  { code: "THS-F0103", name: "水务", category: "industry", parent: "公用事业" },

  // 交通运输
  { code: "THS-G01", name: "交通运输", category: "industry" },
  { code: "THS-G0101", name: "航空机场", category: "industry", parent: "交通运输" },
  { code: "THS-G0102", name: "航运港口", category: "industry", parent: "交通运输" },
  { code: "THS-G0103", name: "公路铁路", category: "industry", parent: "交通运输" },
  { code: "THS-G0104", name: "物流", category: "industry", parent: "交通运输" },

  // 房地产
  { code: "THS-H01", name: "房地产", category: "industry" },
  { code: "THS-H0101", name: "房地产开发", category: "industry", parent: "房地产" },
  { code: "THS-H0102", name: "房地产服务", category: "industry", parent: "房地产" },

  // 金融
  { code: "THS-I01", name: "银行", category: "industry" },
  { code: "THS-I0101", name: "国有大行", category: "industry", parent: "银行" },
  { code: "THS-I0102", name: "股份行", category: "industry", parent: "银行" },
  { code: "THS-I0103", name: "城商行", category: "industry", parent: "银行" },
  { code: "THS-I02", name: "证券", category: "industry" },
  { code: "THS-I03", name: "保险", category: "industry" },
  { code: "THS-I04", name: "多元金融", category: "industry" },

  // 商业贸易
  { code: "THS-J01", name: "商贸零售", category: "industry" },
  { code: "THS-J0101", name: "一般零售", category: "industry", parent: "商贸零售" },
  { code: "THS-J0102", name: "互联网电商", category: "industry", parent: "商贸零售" },
  { code: "THS-J0103", name: "贸易", category: "industry", parent: "商贸零售" },

  // 建筑装饰
  { code: "THS-K01", name: "建筑装饰", category: "industry" },
  { code: "THS-K0101", name: "房屋建设", category: "industry", parent: "建筑装饰" },
  { code: "THS-K0102", name: "基建", category: "industry", parent: "建筑装饰" },
  { code: "THS-K0103", name: "装修", category: "industry", parent: "建筑装饰" },

  // 机械设备
  { code: "THS-L01", name: "机械设备", category: "industry" },
  { code: "THS-L0101", name: "工程机械", category: "industry", parent: "机械设备" },
  { code: "THS-L0102", name: "专用设备", category: "industry", parent: "机械设备" },
  { code: "THS-L0103", name: "通用设备", category: "industry", parent: "机械设备" },
  { code: "THS-L0104", name: "运输设备", category: "industry", parent: "机械设备" },

  // 国防军工
  { code: "THS-M01", name: "国防军工", category: "industry" },
  { code: "THS-M0101", name: "航空装备", category: "industry", parent: "国防军工" },
  { code: "THS-M0102", name: "航天装备", category: "industry", parent: "国防军工" },
  { code: "THS-M0103", name: "船舶制造", category: "industry", parent: "国防军工" },
  { code: "THS-M0104", name: "地面兵装", category: "industry", parent: "国防军工" },

  // 汽车
  { code: "THS-N01", name: "汽车", category: "industry" },
  { code: "THS-N0101", name: "乘用车", category: "industry", parent: "汽车" },
  { code: "THS-N0102", name: "商用车", category: "industry", parent: "汽车" },
  { code: "THS-N0103", name: "汽车零部件", category: "industry", parent: "汽车" },

  // 美容护理
  { code: "THS-O01", name: "美容护理", category: "industry" },

  // 电力设备（新能源主体）
  { code: "THS-P01", name: "电力设备", category: "industry" },
  { code: "THS-P0101", name: "光伏设备", category: "industry", parent: "电力设备" },
  { code: "THS-P0102", name: "风电设备", category: "industry", parent: "电力设备" },
  { code: "THS-P0103", name: "电池", category: "industry", parent: "电力设备" },
  { code: "THS-P0104", name: "电网设备", category: "industry", parent: "电力设备" },

  // 煤炭
  { code: "THS-Q01", name: "煤炭", category: "industry" },
  { code: "THS-Q0101", name: "动力煤", category: "industry", parent: "煤炭" },
  { code: "THS-Q0102", name: "焦煤", category: "industry", parent: "煤炭" },

  // 石油石化
  { code: "THS-R01", name: "石油石化", category: "industry" },
  { code: "THS-R0101", name: "上游油气", category: "industry", parent: "石油石化" },
  { code: "THS-R0102", name: "炼化", category: "industry", parent: "石油石化" },
  { code: "THS-R0103", name: "油服", category: "industry", parent: "石油石化" },

  // 环保
  { code: "THS-S01", name: "环保", category: "industry" },

  // 传媒
  { code: "THS-T01", name: "传媒", category: "industry" },
  { code: "THS-T0101", name: "游戏", category: "industry", parent: "传媒" },
  { code: "THS-T0102", name: "影视", category: "industry", parent: "传媒" },
  { code: "THS-T0103", name: "广告营销", category: "industry", parent: "传媒" },
  { code: "THS-T0104", name: "出版", category: "industry", parent: "传媒" },

  // 计算机
  { code: "THS-U01", name: "计算机", category: "industry" },
  { code: "THS-U0101", name: "软件开发", category: "industry", parent: "计算机" },
  { code: "THS-U0102", name: "IT 服务", category: "industry", parent: "计算机" },
  { code: "THS-U0103", name: "信息安全", category: "industry", parent: "计算机" },

  // 通信
  { code: "THS-V01", name: "通信", category: "industry" },
  { code: "THS-V0101", name: "运营商", category: "industry", parent: "通信" },
  { code: "THS-V0102", name: "通信设备", category: "industry", parent: "通信" },

  // 社服
  { code: "THS-W01", name: "社会服务", category: "industry" },
  { code: "THS-W0101", name: "旅游及景区", category: "industry", parent: "社会服务" },
  { code: "THS-W0102", name: "酒店餐饮", category: "industry", parent: "社会服务" },
  { code: "THS-W0103", name: "教育", category: "industry", parent: "社会服务" },

  // 综合
  { code: "THS-X01", name: "综合", category: "industry" },
];

// === 同花顺概念板块（精选主流热门） ===
export const THS_CONCEPT: TonghuashunSector[] = [
  // AI 产业链
  { code: "THS-C-AI", name: "人工智能", category: "concept" },
  { code: "THS-C-AI-LLM", name: "大模型", category: "concept", parent: "人工智能" },
  { code: "THS-C-AI-CHIP", name: "AI 芯片", category: "concept", parent: "人工智能" },
  { code: "THS-C-AI-COMPUTE", name: "算力", category: "concept", parent: "人工智能" },
  { code: "THS-C-AI-AGENT", name: "AI Agent / Agentic", category: "concept", parent: "人工智能" },
  { code: "THS-C-AI-ROBOTIC", name: "人形机器人", category: "concept", parent: "人工智能" },
  { code: "THS-C-AI-AGENT-AUTO", name: "智能驾驶", category: "concept", parent: "人工智能" },

  // 半导体
  { code: "THS-C-CHIP", name: "国产芯片", category: "concept" },
  { code: "THS-C-CHIP-EQ", name: "半导体设备", category: "concept", parent: "国产芯片" },
  { code: "THS-C-CHIP-MAT", name: "半导体材料", category: "concept", parent: "国产芯片" },
  { code: "THS-C-CHIP-DESIGN", name: "IC 设计", category: "concept", parent: "国产芯片" },
  { code: "THS-C-CHIP-MFG", name: "晶圆代工", category: "concept", parent: "国产芯片" },
  { code: "THS-C-HBM", name: "HBM / 高带宽存储", category: "concept" },
  { code: "THS-C-CPO", name: "CPO", category: "concept" },
  { code: "THS-C-CCL", name: "PCB / CCL", category: "concept" },

  // 新能源
  { code: "THS-C-EV", name: "新能源车", category: "concept" },
  { code: "THS-C-EV-INT", name: "整车", category: "concept", parent: "新能源车" },
  { code: "THS-C-EV-BAT", name: "动力电池", category: "concept", parent: "新能源车" },
  { code: "THS-C-BAT-SOLID", name: "固态电池", category: "concept", parent: "动力电池" },
  { code: "THS-C-EV-MAT", name: "锂电材料", category: "concept", parent: "新能源车" },
  { code: "THS-C-PV", name: "光伏", category: "concept" },
  { code: "THS-C-WIND", name: "风电", category: "concept" },
  { code: "THS-C-HYDROGEN", name: "氢能", category: "concept" },
  { code: "THS-C-NUCLEAR", name: "可控核聚变", category: "concept" },
  { code: "THS-C-STORAGE", name: "储能", category: "concept" },
  { code: "THS-C-PV-TOPCON", name: "TOPCon", category: "concept", parent: "光伏" },
  { code: "THS-C-PV-HJT", name: "HJT 电池", category: "concept", parent: "光伏" },
  { code: "THS-C-PV-BC", name: "BC 电池", category: "concept", parent: "光伏" },

  // 新兴产业 / 主题
  { code: "THS-C-LOW-ALT", name: "低空经济", category: "concept" },
  { code: "THS-C-EVTOL", name: "eVTOL", category: "concept", parent: "低空经济" },
  { code: "THS-C-DRONE", name: "无人机", category: "concept", parent: "低空经济" },
  { code: "THS-C-DATA", name: "数据要素", category: "concept" },
  { code: "THS-C-BCI", name: "脑机接口", category: "concept" },
  { code: "THS-C-ROBOT", name: "机器人", category: "concept" },
  { code: "THS-C-METAHUMAN", name: "数字人 / AIGC", category: "concept" },
  { code: "THS-C-COMMERCIAL-AIR", name: "商业航天", category: "concept" },
  { code: "THS-C-SATELLITE", name: "卫星互联网", category: "concept" },
  { code: "THS-C-BCI-HBM", name: "数据要素 × AI", category: "concept" },

  // 医药
  { code: "THS-C-INNOV-DRUG", name: "创新药", category: "concept" },
  { code: "THS-C-ADC", name: "ADC 抗体偶联", category: "concept", parent: "创新药" },
  { code: "THS-C-GLP-1", name: "GLP-1 减肥药", category: "concept" },
  { code: "THS-C-CGM", name: "CGM 连续血糖监测", category: "concept" },
  { code: "THS-C-MEDICAL-DEV", name: "医疗器械", category: "concept" },
  { code: "THS-C-TCM", name: "中药", category: "concept" },

  // 消费
  { code: "THS-C-IP", name: "IP 经济 / 谷子", category: "concept" },
  { code: "THS-C-TOURISM", name: "旅游", category: "concept" },
  { code: "THS-C-SPRING-FEST", name: "春节概念", category: "concept" },
  { code: "THS-C-BAIJIU", name: "白酒", category: "concept" },

  // 金融
  { code: "THS-C-BROKER", name: "券商", category: "concept" },
  { code: "THS-C-INSURANCE", name: "保险", category: "concept" },
  { code: "THS-C-DIVIDEND", name: "高股息 / 中字头", category: "concept" },
  { code: "THS-C-BANK", name: "银行", category: "concept" },

  // 资源 / 周期
  { code: "THS-C-OIL", name: "原油", category: "concept" },
  { code: "THS-C-GOLD", name: "黄金", category: "concept" },
  { code: "THS-C-COPPER", name: "铜", category: "concept" },
  { code: "THS-C-IRON", name: "钢铁", category: "concept" },
  { code: "THS-C-COAL", name: "煤炭", category: "concept" },

  // 出海 / 全球化
  { code: "THS-C-GO-GLOBAL", name: "出海概念", category: "concept" },
  { code: "THS-C-CROSS-BORDER", name: "跨境电商", category: "concept" },

  // 华为产业链
  { code: "THS-C-HUAWEI", name: "华为产业链", category: "concept" },
  { code: "THS-C-HUAWEI-CAR", name: "华为汽车", category: "concept", parent: "华为产业链" },
  { code: "THS-C-HARMONY", name: "鸿蒙", category: "concept", parent: "华为产业链" },

  // 苹果 / 特斯拉产业链
  { code: "THS-C-APPLE", name: "苹果产业链", category: "concept" },
  { code: "THS-C-TESLA", name: "特斯拉产业链", category: "concept" },
];

// === 同花顺风格板块（按资金特征 / 主题维度） ===
export const THS_STYLE: TonghuashunSector[] = [
  { code: "THS-S-LARGE", name: "大盘股", category: "style" },
  { code: "THS-S-MID", name: "中盘股", category: "style" },
  { code: "THS-S-SMALL", name: "小盘股", category: "style" },
  { code: "THS-S-GROWTH", name: "成长股", category: "style" },
  { code: "THS-S-VALUE", name: "价值股", category: "style" },
  { code: "THS-S-CYCLICAL", name: "周期股", category: "style" },
  { code: "THS-S-DEFENSIVE", name: "防御股", category: "style" },
  { code: "THS-S-MOMENTUM", name: "动量股", category: "style" },
  { code: "THS-S-VALUE-TRAP", name: "价值陷阱", category: "style" },
  { code: "THS-S-HIGH-OCCUPANCY", name: "高机构持仓", category: "style" },
];

// === 同花顺地域板块 ===
export const THS_REGION: TonghuashunSector[] = [
  { code: "THS-R-BJ", name: "北京板块", category: "region" },
  { code: "THS-R-SH", name: "上海板块", category: "region" },
  { code: "THS-R-GD", name: "广东板块", category: "region" },
  { code: "THS-R-SZ", name: "深圳板块", category: "region" },
  { code: "THS-R-ZJ", name: "浙江板块", category: "region" },
  { code: "THS-R-JS", name: "江苏板块", category: "region" },
  { code: "THS-R-SC", name: "四川板块", category: "region" },
  { code: "THS-R-HUBEI", name: "湖北板块", category: "region" },
  { code: "THS-R-HUNAN", name: "湖南板块", category: "region" },
  { code: "THS-R-SD", name: "山东板块", category: "region" },
  { code: "THS-R-FJ", name: "福建板块", category: "region" },
  { code: "THS-R-AH", name: "安徽板块", category: "region" },
  { code: "THS-R-HENAN", name: "河南板块", category: "region" },
  { code: "THS-R-LN", name: "辽宁板块", category: "region" },
];

// 韩国常用板块（补充）
export const THS_KR: TonghuashunSector[] = [
  { code: "KR-SEMI", name: "韩国半导体", category: "industry" },
  { code: "KR-AUTO", name: "韩国汽车", category: "industry" },
  { code: "KR-BIO", name: "韩国生物", category: "industry" },
  { code: "KR-BAT", name: "韩国电池", category: "industry" },
  { code: "KR-STEEL", name: "韩国钢铁", category: "industry" },
];

export const ALL_THS_SECTORS: TonghuashunSector[] = [
  ...THS_INDUSTRY,
  ...THS_CONCEPT,
  ...THS_STYLE,
  ...THS_REGION,
  ...THS_KR,
];

export const THS_CATEGORY_META: Record<TonghuashunSector["category"], { label: string; tone: string }> = {
  industry: { label: "行业板块", tone: "bg-ink-50 text-ink-700" },
  concept: { label: "概念板块", tone: "bg-ink-50 text-ink-700" },
  style: { label: "风格板块", tone: "bg-red-50 text-red-700" },
  region: { label: "地域板块", tone: "bg-green-50 text-green-700" },
};

// 把同花顺板块映射到本地板块库（用来关联 sample stock sectorKeys）
// 例：同花顺的 "THS-C-AI" 对应 cn-software（AI 软件）和 kr-semicon（韩股 AI）
const SECTOR_ALIAS_MAP: Record<string, string[]> = {
  // 概念 → 本地 sectorKeys
  "THS-C-AI": ["cn-software", "kr-semicon"],
  "THS-C-AI-LLM": ["cn-software"],
  "THS-C-AI-COMPUTE": ["cn-software"],
  "THS-C-EV": ["cn-nev"],
  "THS-C-EV-INT": ["cn-nev"],
  "THS-C-EV-BAT": ["cn-nev"],
  "THS-C-EV-MAT": ["cn-nev"],
  "THS-C-PV": ["cn-nev"],
  "THS-C-WIND": ["cn-nev"],
  "THS-C-STORAGE": ["cn-nev"],
  "THS-C-CHIP": ["cn-semicon"],
  "THS-C-HBM": ["cn-semicon", "kr-semicon"],
  "THS-C-BROKER": ["cn-broker"],
  "THS-C-BANK": ["cn-bank"],
  "THS-C-INSURANCE": ["cn-insurance"],
  "THS-C-DIVIDEND": ["cn-bank"],
  "THS-C-BAIJIU": ["cn-consumer"],
  "THS-C-IRON": ["cn-metals"],
  "THS-C-COAL": ["cn-energy"],
  "THS-C-OIL": ["cn-energy"],
  "THS-C-GOLD": ["cn-metals"],
  "THS-C-TCM": ["cn-pharma"],
  "THS-C-INNOV-DRUG": ["cn-pharma"],
  "THS-C-MEDICAL-DEV": ["cn-pharma"],
  "THS-C-TOURISM": ["cn-media"],
  "THS-C-LOGISTICS": ["cn-logistics"],
  "THS-C-HUAWEI": ["cn-software"],
  "THS-C-HARMONY": ["cn-software"],
  "THS-C-HUAWEI-CAR": ["cn-nev"],
  "THS-C-APPLE": ["cn-consumer"],
  "THS-C-TESLA": ["cn-nev"],
  "THS-C-CROSS-BORDER": ["cn-software"],
  "THS-C-IP": ["cn-media"],
  "THS-C-METAHUMAN": ["cn-media"],

  // 行业 → 本地 sectorKeys
  "THS-D01": ["cn-semicon", "cn-software"],
  "THS-D0101": ["cn-semicon"],
  "THS-D0102": ["cn-consumer"],
  "THS-D0103": ["cn-semicon"],
  "THS-D0104": ["cn-software"],
  "THS-D0105": ["cn-semicon"],
  "THS-D02": ["cn-consumer"],
  "THS-D0201": ["cn-consumer"],
  "THS-D03": ["cn-consumer"],
  "THS-D0301": ["cn-consumer"],
  "THS-D0302": ["cn-consumer"],
  "THS-D0303": ["cn-consumer"],
  "THS-D0304": ["cn-consumer"],
  "THS-D0501": ["cn-consumer"],
  "THS-E01": ["cn-pharma"],
  "THS-E0101": ["cn-pharma"],
  "THS-E0102": ["cn-pharma"],
  "THS-E0103": ["cn-pharma"],
  "THS-E0104": ["cn-pharma"],
  "THS-E0106": ["cn-pharma"],
  "THS-G0104": ["cn-logistics"],
  "THS-H01": ["cn-realestate"],
  "THS-H0101": ["cn-realestate"],
  "THS-I01": ["cn-bank"],
  "THS-I02": ["cn-broker"],
  "THS-I03": ["cn-insurance"],
  "THS-K0102": ["cn-infra"],
  "THS-L0101": ["cn-industrial"],
  "THS-L0104": ["cn-industrial"],
  "THS-M01": ["cn-defense"],
  "THS-M0101": ["cn-defense"],
  "THS-N0103": ["cn-nev"],
  "THS-P01": ["cn-nev"],
  "THS-P0101": ["cn-nev"],
  "THS-P0102": ["cn-nev"],
  "THS-P0103": ["cn-nev"],
  "THS-Q01": ["cn-energy"],
  "THS-R01": ["cn-energy"],
  "THS-T01": ["cn-media"],
  "THS-U01": ["cn-software"],
  "THS-U0101": ["cn-software"],
  "THS-V0102": ["cn-software"],
  "THS-C-AI-CHIP": ["cn-semicon"],

  // 韩国
  "KR-SEMI": ["kr-semicon"],
  "KR-AUTO": ["kr-auto"],
};

export function mapThsSectorToLocalKeys(thsCode: string): string[] {
  return SECTOR_ALIAS_MAP[thsCode] ?? [];
}

export function getThsByLocalKey(localKey: string): TonghuashunSector[] {
  return ALL_THS_SECTORS.filter((s) => SECTOR_ALIAS_MAP[s.code]?.includes(localKey));
}

// 同花顺板块分组（一级 + 二级）
export function groupByParent(sectors: TonghuashunSector[]): { parent: string; items: TonghuashunSector[] }[] {
  const top = sectors.filter((s) => !s.parent);
  return top.map((t) => ({
    parent: t.name,
    items: sectors.filter((s) => s.parent === t.name),
  }));
}
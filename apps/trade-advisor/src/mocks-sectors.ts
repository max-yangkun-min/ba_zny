// 东方财富板块分类体系预置库（行业板块 / 概念板块 / 地域板块）
// 数据来源：东方财富板块分类（按公开分类口径整理，板块名沿用东方财富习惯命名）
// 注意：本库是"可导入的板块清单"，真正的数据存到 应用数据库 sectors 表后才生效

export type SectorCategory = "industry" | "concept" | "region";
export type SectorMarket = "CN" | "KR" | "GLOBAL";

export interface PresetSector {
  /** 板块代码（东方财富口径） */
  code: string;
  /** 板块名 */
  name: string;
  /** 分类：行业 / 概念 / 地域 */
  category: SectorCategory;
  /** 所属市场 */
  market: SectorMarket;
  /** 板块描述（沿用东方财富简介） */
  description: string;
  /** 该板块的代表股（股票代码列表） */
  representativeStocks: string[];
  /** 上级板块（一级行业，如"半导体"属于"科技"） */
  parent?: string;
}

// === 行业板块（按申万 + 东方财富二级分类口径） ===
export const PRESET_INDUSTRY: PresetSector[] = [
  // 科技
  { code: "BK0421", name: "半导体", category: "industry", market: "CN", description: "集成电路设计、制造、封测、设备", parent: "科技", representativeStocks: ["688981", "002371", "688041", "603501", "300782", "688012", "300661", "002049"] },
  { code: "BK0448", name: "软件 AI", category: "industry", market: "CN", description: "基础软件、应用软件、AI 大模型", parent: "科技", representativeStocks: ["600588", "600845", "002230", "300033", "600271"] },
  { code: "BK0420", name: "消费电子", category: "industry", market: "CN", description: "手机零部件、声学、面板", parent: "科技", representativeStocks: [] },
  { code: "BK0473", name: "通信设备", category: "industry", market: "CN", description: "5G、运营商、光通信", parent: "科技", representativeStocks: [] },
  // 新能源
  { code: "BK0900", name: "新能源汽车", category: "industry", market: "CN", description: "整车、动力电池、锂电材料", parent: "新能源", representativeStocks: ["002594", "300750", "300014", "002460", "601012", "002129", "600438"] },
  { code: "BK0575", name: "光伏", category: "industry", market: "CN", description: "硅料、硅片、电池片、组件", parent: "新能源", representativeStocks: ["601012", "002129", "600438"] },
  { code: "BK0481", name: "风电", category: "industry", market: "CN", description: "整机、零部件、海风", parent: "新能源", representativeStocks: [] },
  { code: "BK0574", name: "储能", category: "industry", market: "CN", description: "储能电池、PCS、系统集成", parent: "新能源", representativeStocks: [] },
  // 医药
  { code: "BK0464", name: "化学制药", category: "industry", market: "CN", description: "化药、创新药", parent: "医药", representativeStocks: ["600276", "600196"] },
  { code: "BK0465", name: "中药", category: "industry", market: "CN", description: "中药 OTC、品牌中药", parent: "医药", representativeStocks: ["600436"] },
  { code: "BK0466", name: "生物制品", category: "industry", market: "CN", description: "疫苗、血制品", parent: "医药", representativeStocks: ["000661"] },
  { code: "BK0475", name: "医疗器械", category: "industry", market: "CN", description: "IVD、影像、设备", parent: "医药", representativeStocks: ["300760"] },
  // 消费
  { code: "BK0438", name: "白酒", category: "industry", market: "CN", description: "高端、次高端白酒", parent: "消费", representativeStocks: ["600519", "000858", "000568"] },
  { code: "BK0432", name: "食品饮料", category: "industry", market: "CN", description: "乳业、调味品、休闲食品", parent: "消费", representativeStocks: ["600887", "603288"] },
  { code: "BK0456", name: "家电", category: "industry", market: "CN", description: "白电、厨电、小家电", parent: "消费", representativeStocks: ["000333", "000651"] },
  { code: "BK0422", name: "纺织服饰", category: "industry", market: "CN", description: "服装家纺", parent: "消费", representativeStocks: [] },
  // 金融
  { code: "BK0477", name: "银行", category: "industry", market: "CN", description: "国有大行、股份行、城商行", parent: "金融", representativeStocks: ["600036", "601398", "601166"] },
  { code: "BK0474", name: "证券", category: "industry", market: "CN", description: "券商、互联网券商", parent: "金融", representativeStocks: ["300059", "300033"] },
  { code: "BK0492", name: "保险", category: "industry", market: "CN", description: "寿险、财险", parent: "金融", representativeStocks: ["601318", "601628"] },
  { code: "BK0733", name: "多元金融", category: "industry", market: "CN", description: "信托、租赁、金控", parent: "金融", representativeStocks: [] },
  // 周期
  { code: "BK0479", name: "房地产开发", category: "industry", market: "CN", description: "住宅、商业地产", parent: "周期", representativeStocks: ["600048", "001979"] },
  { code: "BK0424", name: "建筑工程", category: "industry", market: "CN", description: "房建、基建、专业工程", parent: "周期", representativeStocks: ["601668", "601800"] },
  { code: "BK0471", name: "钢铁", category: "industry", market: "CN", description: "普钢、特钢", parent: "周期", representativeStocks: [] },
  { code: "BK0429", name: "水泥", category: "industry", market: "CN", description: "水泥、玻璃", parent: "周期", representativeStocks: [] },
  { code: "BK0437", name: "煤炭", category: "industry", market: "CN", description: "动力煤、焦煤", parent: "周期", representativeStocks: ["601088"] },
  { code: "BK0480", name: "石油石化", category: "industry", market: "CN", description: "上游、油服、炼化", parent: "周期", representativeStocks: ["600028", "601857"] },
  { code: "BK0478", name: "有色金属", category: "industry", market: "CN", description: "黄金、铜、铝、锂", parent: "周期", representativeStocks: ["601899"] },
  { code: "BK0459", name: "化工", category: "industry", market: "CN", description: "基础化工、新材料", parent: "周期", representativeStocks: ["002709"] },
  // 制造
  { code: "BK0439", name: "汽车整车", category: "industry", market: "CN", description: "乘用车、商用车", parent: "制造", representativeStocks: ["002594"] },
  { code: "BK0482", name: "汽车零部件", category: "industry", market: "CN", description: "零部件、汽饰", parent: "制造", representativeStocks: [] },
  { code: "BK0425", name: "工程机械", category: "industry", market: "CN", description: "挖掘机、起重机、混凝土机械", parent: "制造", representativeStocks: ["600031"] },
  { code: "BK0457", name: "电气设备", category: "industry", market: "CN", description: "电网、电机、电源", parent: "制造", representativeStocks: ["000338"] },
  { code: "BK0734", name: "新材料", category: "industry", market: "CN", description: "碳纤维、特种材料", parent: "制造", representativeStocks: ["300699"] },
  // 军工 / 公用
  { code: "BK0490", name: "国防军工", category: "industry", market: "CN", description: "航空、航天、船舶、兵器", parent: "军工公用", representativeStocks: ["600760", "600316", "600893"] },
  { code: "BK0428", name: "电力", category: "industry", market: "CN", description: "火电、水电、新能源运营", parent: "军工公用", representativeStocks: [] },
  { code: "BK0423", name: "环保", category: "industry", market: "CN", description: "水务、固废、烟气治理", parent: "军工公用", representativeStocks: [] },
  // 传媒 / 物流
  { code: "BK0486", name: "文化传媒", category: "industry", market: "CN", description: "影视、游戏、广告", parent: "TMT", representativeStocks: ["300413", "002027"] },
  { code: "BK0472", name: "物流", category: "industry", market: "CN", description: "快递、跨境物流、仓储", parent: "TMT", representativeStocks: ["002120", "600233"] },
  { code: "BK0426", name: "零售", category: "industry", market: "CN", description: "超市、电商、专卖", parent: "消费", representativeStocks: [] },
];

// === 概念板块（按题材 / 主题） ===
export const PRESET_CONCEPT: PresetSector[] = [
  { code: "BK1168", name: "人工智能", category: "concept", market: "CN", description: "AI 大模型、AI 应用、算力", representativeStocks: ["002230", "300033", "300059"] },
  { code: "BK1169", name: "华为产业链", category: "concept", market: "CN", description: "鸿蒙、鲲鹏、华为汽车", representativeStocks: [] },
  { code: "BK1184", name: "HBM", category: "concept", market: "GLOBAL", description: "高带宽存储", representativeStocks: ["000660.KS", "005930.KS"] },
  { code: "BK1185", name: "国产芯片", category: "concept", market: "CN", description: "国产替代主线", representativeStocks: ["688981", "002371", "688041", "603501"] },
  { code: "BK1186", name: "CPO", category: "concept", market: "GLOBAL", description: "光电共封装", representativeStocks: [] },
  { code: "BK1187", name: "机器人", category: "concept", market: "CN", description: "人形机器人、工业机器人", representativeStocks: [] },
  { code: "BK1188", name: "低空经济", category: "concept", market: "CN", description: "eVTOL、低空物流", representativeStocks: [] },
  { code: "BK1189", name: "固态电池", category: "concept", market: "CN", description: "固态/半固态电池技术", representativeStocks: [] },
  { code: "BK1190", name: "脑机接口", category: "concept", market: "CN", description: "脑机接口技术", representativeStocks: [] },
  { code: "BK1191", name: "数据要素", category: "concept", market: "CN", description: "公共数据授权运营", representativeStocks: [] },
  { code: "BK1192", name: "减肥药", category: "concept", market: "CN", description: "GLP-1 类药物", representativeStocks: [] },
  { code: "BK1193", name: "高股息", category: "concept", market: "CN", description: "高股息率、低估值蓝筹", representativeStocks: ["600519", "600036", "601088"] },
  { code: "BK1194", name: "中字头", category: "concept", market: "CN", description: "央企、国企", representativeStocks: ["601668", "601398", "601088", "601857"] },
  { code: "BK1195", name: "算力租赁", category: "concept", market: "CN", description: "AI 算力服务", representativeStocks: [] },
  { code: "BK1196", name: "半导体设备", category: "concept", market: "CN", description: "光刻、刻蚀、薄膜沉积", representativeStocks: ["002371", "688012"] },
  { code: "BK1197", name: "锂电池", category: "concept", market: "CN", description: "动力 + 储能电池产业链", representativeStocks: ["300750", "300014", "002460", "002709"] },
  { code: "BK1198", name: "储能", category: "concept", market: "CN", description: "储能电池、PCS、系统集成", representativeStocks: ["300750"] },
  { code: "BK1199", name: "光伏", category: "concept", market: "CN", description: "硅料、电池片、组件", representativeStocks: ["601012", "002129", "600438"] },
  { code: "BK1200", name: "出海概念", category: "concept", market: "CN", description: "出口/海外营收占比高", representativeStocks: ["002594", "002371"] },
  { code: "BK1201", name: "军工", category: "concept", market: "CN", description: "航空、航天、船舶", representativeStocks: ["600760", "600316", "600893"] },
];

// === 地域板块 ===
export const PRESET_REGION: PresetSector[] = [
  { code: "BK0151", name: "北京板块", category: "region", market: "CN", description: "北京市上市公司", representativeStocks: ["600271", "002230"] },
  { code: "BK0152", name: "上海板块", category: "region", market: "CN", description: "上海市上市公司", representativeStocks: ["600519", "601318"] },
  { code: "BK0153", name: "广东板块", category: "region", market: "CN", description: "广东省上市公司", representativeStocks: ["002594", "000333", "000651"] },
  { code: "BK0154", name: "深圳板块", category: "region", market: "CN", description: "深圳市上市公司", representativeStocks: ["002594"] },
  { code: "BK0155", name: "浙江板块", category: "region", market: "CN", description: "浙江省上市公司", representativeStocks: ["002120"] },
  { code: "BK0156", name: "江苏板块", category: "region", market: "CN", description: "江苏省上市公司", representativeStocks: ["600588", "601688"] },
  { code: "BK0157", name: "四川板块", category: "region", market: "CN", description: "四川省上市公司", representativeStocks: ["601858"] },
  { code: "BK0158", name: "湖北板块", category: "region", market: "CN", description: "湖北省上市公司", representativeStocks: [] },
  { code: "BK0159", name: "湖南板块", category: "region", market: "CN", description: "湖南省上市公司", representativeStocks: [] },
  { code: "BK0160", name: "山东板块", category: "region", market: "CN", description: "山东省上市公司", representativeStocks: [] },
];

// 韩国常用板块
export const PRESET_KR: PresetSector[] = [
  { code: "KR-SEMI", name: "韩国半导体", category: "industry", market: "KR", description: "三星电子、SK 海力士", representativeStocks: ["005930.KS", "000660.KS"] },
  { code: "KR-AUTO", name: "韩国汽车", category: "industry", market: "KR", description: "现代汽车、起亚", representativeStocks: ["005380.KS"] },
  { code: "KR-BAT", name: "韩国电池", category: "industry", market: "KR", description: "LG 新能源、三星 SDI", representativeStocks: [] },
  { code: "KR-BIO", name: "韩国生物", category: "industry", market: "KR", description: "三星生物、Celltrion", representativeStocks: [] },
];

export const ALL_PRESET_SECTORS: PresetSector[] = [
  ...PRESET_INDUSTRY,
  ...PRESET_CONCEPT,
  ...PRESET_REGION,
  ...PRESET_KR,
];

export const CATEGORY_META: Record<SectorCategory, { label: string; tone: string; icon: string }> = {
  industry: { label: "行业板块", tone: "bg-ink-50 text-ink-700", icon: "▤" },
  concept: { label: "概念板块", tone: "bg-ink-50 text-ink-700", icon: "✦" },
  region: { label: "地域板块", tone: "bg-green-50 text-green-700", icon: "◎" },
};

export interface SectorCatalog {
  key: string;
  name: string;
  icon: string;
  desc: string;
  keywords: string[];
}

export const SECTOR_CATALOG: SectorCatalog[] = [
  {
    key: "ai",
    name: "AI 人工智能",
    icon: "🤖",
    desc: "大模型 / 算力 / AI芯片 / Agent / 数据要素 / 智能驾驶 / 机器人",
    keywords: ["人工智能", "大模型", "AI", "算力", "智能驾驶", "机器人", "人形机器人", "数据要素", "AIGC", "数字人", "脑机接口", "智能体", "Agent"],
  },
  {
    key: "tech",
    name: "科技硬件",
    icon: "💻",
    desc: "半导体 / 消费电子 / 通信 / 计算机 / 芯片 / 光模块 / 华为苹果产业链",
    keywords: ["半导体", "芯片", "电子", "通信", "计算机", "软件", "IT", "信息安全", "消费电子", "元件", "光学光电子", "华为", "苹果", "CPO", "PCB", "HBM", "存储", "光模块", "面板", "IC 设计", "晶圆", "运营商", "鸿蒙", "国产芯片", "半导体设备", "半导体材料"],
  },
  {
    key: "med",
    name: "医药生物",
    icon: "💊",
    desc: "创新药 / 医疗器械 / 中药 / 生物制品 / 医疗服务",
    keywords: ["医药", "药", "生物", "医疗", "器械", "制药", "创新药", "ADC", "GLP", "CGM", "中药", "减肥药"],
  },
  {
    key: "newenergy",
    name: "新能源",
    icon: "🔋",
    desc: "锂电 / 光伏 / 风电 / 储能 / 氢能 / 电网设备 / 新能源车",
    keywords: ["新能源", "电池", "锂电", "光伏", "风电", "储能", "氢能", "核聚变", "充电", "TOPCon", "HJT", "BC 电池", "电网"],
  },
  {
    key: "ev",
    name: "汽车链",
    icon: "🚗",
    desc: "整车 / 零部件 / 乘用车商用车 / 华为汽车 / 特斯拉链",
    keywords: ["汽车", "整车", "零部件", "乘用车", "商用车", "特斯拉", "华为汽车", "无人驾驶", "汽车零部件"],
  },
  {
    key: "defense",
    name: "军工航天",
    icon: "🚀",
    desc: "航空 / 航天 / 船舶 / 兵装 / 卫星互联网 / 低空经济",
    keywords: ["军工", "国防", "航空", "航天", "船舶", "兵器", "兵装", "卫星", "低空", "eVTOL", "无人机", "商业航天", "卫星互联网"],
  },
  {
    key: "fin",
    name: "大金融",
    icon: "🏦",
    desc: "银行 / 证券 / 保险 / 多元金融 / 高股息中字头",
    keywords: ["银行", "国有大行", "股份行", "城商行", "证券", "券商", "保险", "金融", "信托", "金控", "多元金融", "高股息", "中字头"],
  },
  {
    key: "consume",
    name: "消费",
    icon: "🛍️",
    desc: "白酒 / 食品饮料 / 家电 / 零售 / 旅游 / 纺服 / 农业 / 教育 / 美容",
    keywords: ["消费", "白酒", "食品", "饮料", "乳品", "调味", "家电", "家用电器", "零售", "电商", "旅游", "酒店", "餐饮", "纺织", "服饰", "家居", "农业", "农林牧渔", "养殖", "种植", "畜牧", "渔业", "林业", "造纸", "轻工", "贸易", "美容", "社会服务", "教育", "春节", "商贸", "旅游及景区"],
  },
  {
    key: "cycle",
    name: "周期资源",
    icon: "⛏️",
    desc: "有色 / 钢铁 / 煤炭 / 石油石化 / 化工 / 建材 / 地产基建",
    keywords: ["有色", "钢铁", "普钢", "特钢", "煤炭", "动力煤", "焦煤", "石油", "石化", "油气", "化工", "水泥", "建材", "房地产", "地产", "建筑", "基建", "黄金", "铜", "铝", "锂电材料", "化学", "农用", "炼化", "油服", "原油", "房屋建设", "装修", "建筑装饰"],
  },
  {
    key: "industry",
    name: "制造",
    icon: "🏭",
    desc: "机械 / 工程机械 / 电力设备 / 电气 / 环保 / 出海链",
    keywords: ["机械", "设备", "电力设备", "电气", "环保", "通用", "专用", "工程机械", "机器人", "出海"],
  },
  {
    key: "defensive",
    name: "防御公用",
    icon: "🛡️",
    desc: "电力 / 燃气 / 水务 / 公用事业 / 公路铁路 / 机场港口",
    keywords: ["公用", "电力", "燃气", "水务", "交通", "公路", "铁路", "机场", "港口", "航运", "物流", "高速", "交通运输"],
  },
  {
    key: "media",
    name: "TMT 传媒",
    icon: "🎮",
    desc: "传媒 / 游戏 / 影视 / 广告 / 出版 / IP 经济",
    keywords: ["传媒", "游戏", "影视", "广告", "出版", "文化", "IP", "谷子"],
  },
  {
    key: "other",
    name: "其他 / 风格",
    icon: "📌",
    desc: "风格板块（大盘/小盘/成长/价值）与地域板块",
    keywords: ["大盘", "中盘", "小盘", "成长", "价值", "周期", "防御", "动量", "机构", "板块", "概念", "综合"],
  },
];

export function classifySector(name: string): string {
  for (const cat of SECTOR_CATALOG) {
    for (const kw of cat.keywords) {
      if (name.includes(kw)) return cat.key;
    }
  }
  return "other";
}

export function catalogMeta(key: string): SectorCatalog {
  return SECTOR_CATALOG.find((c) => c.key === key) ?? SECTOR_CATALOG[SECTOR_CATALOG.length - 1];
}

"""Display groups only; selecting a group expands to real THS industry leaves."""

GROUPS = {
    "电子": "半导体 光学光电子 消费电子 元件 其他电子 电子化学品",
    "计算机": "计算机设备 软件开发 IT服务",
    "通信": "通信设备 通信服务",
    "新能源与电力设备": "电池 电机 电网设备 风电设备 光伏设备 其他电源设备",
    "汽车": "汽车整车 汽车零部件 汽车服务及其他",
    "机械制造与军工": "通用设备 专用设备 自动化设备 工程机械 轨交设备 军工装备 军工电子",
    "医药医疗": "化学制药 中药 生物制品 医药商业 医疗器械 医疗服务",
    "食品饮料": "白酒 饮料制造 食品加工制造",
    "消费与服务": "白色家电 黑色家电 小家电 厨卫电器 服装家纺 纺织制造 家居用品 包装印刷 造纸 互联网电商 零售 贸易 旅游及酒店 教育 美容护理 其他社会服务",
    "传媒": "文化传媒 影视院线 游戏",
    "金融": "银行 证券 保险 多元金融",
    "农林牧渔": "种植业与林业 养殖业 农产品加工",
    "化工与材料": "化学原料 化学制品 化学纤维 塑料制品 橡胶制品 农化制品 非金属材料 金属新材料",
    "资源与能源": "贵金属 工业金属 小金属 能源金属 钢铁 煤炭开采加工 油气开采及服务 石油加工贸易",
    "建筑与地产": "建筑材料 建筑装饰 房地产",
    "交通运输": "港口航运 公路铁路运输 机场航运 物流",
    "公用事业与环保": "电力 燃气 环保设备 环境治理",
    "综合": "综合",
}


def group_catalog(nodes):
    parents = {
        leaf: parent for parent, leaves in GROUPS.items() for leaf in leaves.split()
    }
    grouped = {}
    for node in nodes:
        name = node["name"]
        parent = parents.get(name, "其他行业")
        grouped.setdefault(parent, []).append(name)
    return [
        {"name": parent, "children": sorted(set(grouped[parent]))}
        for parent in [*GROUPS, "其他行业"]
        if parent in grouped
    ]

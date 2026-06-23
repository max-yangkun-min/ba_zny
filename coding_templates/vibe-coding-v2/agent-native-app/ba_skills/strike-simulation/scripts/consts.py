"""常量定义 — 目录名、文件名、数据文件路径.

每步一个目录，目录内统一文件名:
  figure.png       — 可视化图
  data.json        — 计算结果(供后续步骤读取)
  explanation.md   — 解释文档
  mechanism.md     — 运行机理文档
  summary.md       — 阶段摘要文档
"""

# ── 步骤目录名 ──
STEP1_DIR = "step1_态势分析"
STEP2_DIR = "step2_威胁识别"
STEP3_DIR = "step3_航渡部署"
STEP4_DIR = "step4_兵力部署"
STEP5_DIR = "step5_武器配置"
STEP6_DIR = "step6_立体打击"
STEP7_DIR = "step7_航线规划"
STEP8_DIR = "step8_齐射方案"
STEP9_DIR = "step9_综合态势"

# ── 每个目录内的标准文件名 ──
DATA_FILE = "data.json"          # 计算结果 (JSON)
FIGURE_FILE = "figure.png"       # 可视化图
EXPLAIN_FILE = "explanation.md"  # 解释文档
MECHANISM_FILE = "mechanism.md"  # 运行机理文档
SUMMARY_FILE = "summary.md"     # 阶段摘要文档

# ── 所有步骤目录列表(有序) ──
ALL_STEPS = [
    STEP1_DIR, STEP2_DIR, STEP3_DIR, STEP4_DIR, STEP5_DIR,
    STEP6_DIR, STEP7_DIR, STEP8_DIR, STEP9_DIR,
]

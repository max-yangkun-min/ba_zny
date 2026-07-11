"""Shared helpers for 航母编队多轴反舰饱和打击 step scripts."""
import json
import sys
import os
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _common.engines.naval_formation import offset_position
from _common.engines.plot_utils import sea_background, save_fig, save_markdown

from scripts.consts import DATA_FILE, FIGURE_FILE, EXPLAIN_FILE, MECHANISM_FILE, SUMMARY_FILE

DEFAULT_OUTPUT = os.path.join(os.path.dirname(os.path.dirname(__file__)), "output")
AXIS_COLORS = ["#3498DB", "#2ECC71", "#E67E22", "#9B59B6", "#E74C3C"]


# ── 目录管理 ──

def _ensure_dir(step_name: str, base: str = DEFAULT_OUTPUT) -> str:
    d = os.path.join(base, step_name)
    os.makedirs(d, exist_ok=True)
    return d


def step_dir(session_dir: str, step_name: str) -> str:
    """获取某步骤的输出目录，自动创建。"""
    d = os.path.join(session_dir, step_name)
    os.makedirs(d, exist_ok=True)
    return d


# ── 数据读写 (JSON) ──

def save_step_data(session_dir: str, step_name: str, data: dict) -> str:
    """将步骤计算结果保存为 JSON 文件。返回文件路径。"""
    d = step_dir(session_dir, step_name)
    path = os.path.join(d, DATA_FILE)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    return path


def load_step_data(session_dir: str, step_name: str) -> dict:
    """从文件夹读取前序步骤的计算结果。不需要参数传递。"""
    path = os.path.join(session_dir, step_name, DATA_FILE)
    if not os.path.exists(path):
        raise FileNotFoundError(f"前序步骤数据不存在: {path}，请先执行 {step_name}")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_step_output(session_dir: str, step_name: str, data: dict,
                     fig=None, explain: str = "", mechanism: str = "",
                     summary: str = "") -> dict:
    """一次性保存步骤的全部输出(data.json + figure.png + explanation.md + mechanism.md + summary.md)。

    Returns:
        {"status": "生成完成"}
    """
    d = step_dir(session_dir, step_name)

    # 1. data.json
    data_path = os.path.join(d, DATA_FILE)
    with open(data_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

    # 2. figure.png
    if fig is not None:
        save_fig(fig, d, FIGURE_FILE)

    # 3. explanation.md
    if explain:
        save_markdown(explain, d, EXPLAIN_FILE)

    # 4. mechanism.md
    if mechanism:
        save_markdown(mechanism, d, MECHANISM_FILE)

    # 5. summary.md
    if summary:
        save_markdown(summary, d, SUMMARY_FILE)

    return {"status": "生成完成"}


# ── 绘图 ──

def _geo_plot_setup(ax, title=""):
    """Setup a lon/lat map plot. 自动检测 GeoAxes 并添加海图背景。"""
    is_geo = False
    try:
        from cartopy.mpl.geoaxes import GeoAxes
        is_geo = isinstance(ax, GeoAxes)
    except ImportError:
        pass

    if not is_geo:
        sea_background(ax)
        ax.set_xlabel("经度 (°E)", fontsize=11)
        ax.set_ylabel("纬度 (°N)", fontsize=11)

    if title:
        ax.set_title(title, fontsize=14, fontweight="bold")


# ── 敌方编队构建 ──

def _build_enemy_formation(center, ship_specs):
    """Build enemy fleet with ring formation around center (lon,lat)."""
    ships = []
    for spec in ship_specs:
        count = spec.get("count", 1)
        ring_r = spec.get("ring_radius_km", 0)
        offset = spec.get("offset_deg", 0)
        for i in range(count):
            theta = offset + i * (360 / max(count, 1))
            if ring_r > 0:
                lon, lat = offset_position(center[0], center[1], theta, ring_r)
            else:
                lon, lat = center[0], center[1]
            ships.append({
                "id": f"{spec['type']}-{len(ships)+1:02d}",
                "type": spec["type"], "lon": round(lon, 4), "lat": round(lat, 4),
                "ring_radius_km": ring_r,
                "defense_per_ship": spec.get("defense_per_ship", 8),
                "attack_per_ship": spec.get("attack_per_ship", 5.6),
                "staying_power": spec.get("staying_power", 3),
                "sam_count": spec.get("sam_count", 48),
                "missile_count": spec.get("missile_count", 8),
                "priority": spec.get("priority", 3),
            })
    return ships

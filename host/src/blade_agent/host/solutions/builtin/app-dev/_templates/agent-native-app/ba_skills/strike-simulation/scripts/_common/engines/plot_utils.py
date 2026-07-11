"""Shared matplotlib plotting utilities for naval combat skills."""
import os
from pathlib import Path
from typing import Optional

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt


def setup_chinese_font():
    """Configure matplotlib for Chinese text rendering."""
    import matplotlib.font_manager as fm

    # ── 1. Try bundled font shipped with this project ──
    _bundled_font = Path(__file__).parent / "fonts" / "NotoSansCJKsc-Regular.otf"
    if _bundled_font.exists():
        # Register the bundled font so matplotlib knows about it
        fm.fontManager.addfont(str(_bundled_font))
        prop = fm.FontProperties(fname=str(_bundled_font))
        font_name = prop.get_name()  # "Noto Sans CJK SC"
        plt.rcParams["font.sans-serif"] = [font_name] + plt.rcParams["font.sans-serif"]
        plt.rcParams["axes.unicode_minus"] = False
        return

    # ── 2. Rebuild cache and search system fonts ──
    fm._load_fontmanager(try_read_cache=False)

    candidates = [
        "WenQuanYi Zen Hei", "WenQuanYi Micro Hei",
        "Noto Sans CJK SC", "Source Han Sans SC",
        "SimHei", "Microsoft YaHei", "PingFang SC",
        "Arial Unicode MS",
    ]
    available = {f.name for f in fm.fontManager.ttflist}
    chosen = None
    for font in candidates:
        if font in available:
            chosen = font
            break

    if chosen:
        plt.rcParams["font.sans-serif"] = [chosen] + plt.rcParams["font.sans-serif"]
    else:
        # Fallback: try all candidates anyway
        plt.rcParams["font.sans-serif"] = candidates + plt.rcParams["font.sans-serif"]

    plt.rcParams["axes.unicode_minus"] = False


def save_fig(fig: plt.Figure, output_dir: str, filename: str = "figure.png", dpi: int = 150) -> str:
    """Save figure to file and return the path."""
    os.makedirs(output_dir, exist_ok=True)
    path = os.path.join(output_dir, filename)
    fig.savefig(path, dpi=dpi, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    return path


def save_markdown(content: str, output_dir: str, filename: str) -> str:
    """Save markdown content to file and return the path."""
    os.makedirs(output_dir, exist_ok=True)
    path = os.path.join(output_dir, filename)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return path


def make_output_dir(base_dir: str, step_name: str) -> str:
    """Create and return output directory for a step."""
    d = os.path.join(base_dir, step_name)
    os.makedirs(d, exist_ok=True)
    return d


# ── Reusable drawing helpers ──────────────────────────────────────────────


def draw_ship_marker(ax, x, y, ship_type: str, label: str = "", color: str = "blue", size: float = 100):
    """Draw a ship marker with appropriate symbol."""
    markers = {"carrier": "*", "destroyer": "s", "frigate": "D", "submarine": "v", "default": "^"}
    m = markers.get(ship_type, markers["default"])
    ax.scatter(x, y, marker=m, s=size, c=color, zorder=5, edgecolors="black", linewidths=0.5)
    if label:
        ax.annotate(label, (x, y), textcoords="offset points", xytext=(5, 5), fontsize=7, color=color)


def draw_coverage_circle(ax, x, y, radius, color="green", alpha=0.1, linestyle="-", label=None):
    """Draw a coverage circle (e.g. sonar / AA range)."""
    circle = plt.Circle((x, y), radius, fill=True, facecolor=color, alpha=alpha,
                         edgecolor=color, linestyle=linestyle, linewidth=1)
    ax.add_patch(circle)
    if label:
        circle.set_label(label)


def draw_arrow(ax, x0, y0, x1, y1, color="gray", linewidth=1, style="->"):
    """Draw an arrow between two points."""
    ax.annotate("", xy=(x1, y1), xytext=(x0, y0),
                arrowprops=dict(arrowstyle=style, color=color, lw=linewidth))


def sea_background(ax, xlim=None, ylim=None):
    """Set ocean-like background."""
    ax.set_facecolor("#E8F4FD")
    if xlim:
        ax.set_xlim(xlim)
    if ylim:
        ax.set_ylim(ylim)
    ax.grid(True, alpha=0.3, linestyle=":")


# ── Cartopy 海图背景 ──────────────────────────────────────────────────────

def _has_local_shapefile(category: str, name: str, resolution: str = "110m") -> bool:
    """检查 Natural Earth shapefile 是否已缓存在本地（不触发下载）。"""
    import cartopy
    data_dir = cartopy.config.get("data_dir", "")
    if not data_dir:
        return False
    shp = Path(data_dir) / "shapefiles" / "natural_earth" / category / f"ne_{resolution}_{name}.shp"
    return shp.exists()


def _find_best_resolution(category: str, name: str) -> Optional[str]:
    """从本地缓存中找到最佳可用分辨率，优先高分辨率。"""
    for res in ("10m", "50m", "110m"):
        if _has_local_shapefile(category, name, res):
            return res
    return None


def sea_chart_background(ax):
    """为 GeoAxes 添加海图背景: 海洋、陆地、海岸线、经纬网格。

    ax 必须是 cartopy GeoAxes (通过 create_geo_axes 创建)。
    仅使用本地已缓存的 Natural Earth 数据，不触发远程下载。
    """
    import cartopy.feature as cfeature

    ax.set_facecolor("#D6EEF8")

    features = [
        ("physical", "ocean",     {"facecolor": "#D6EEF8", "zorder": 0}),
        ("physical", "land",      {"facecolor": "#F5E6CA", "edgecolor": "none", "zorder": 0}),
        ("physical", "coastline", {"linewidth": 0.8, "edgecolor": "#8B7355", "zorder": 1}),
        ("cultural", "admin_0_boundary_lines_land", {"linewidth": 0.4, "linestyle": ":", "edgecolor": "#999", "zorder": 1}),
        ("physical", "rivers_lake_centerlines",     {"linewidth": 0.3, "edgecolor": "#7FB3D8", "zorder": 1}),
    ]
    for category, name, style in features:
        res = _find_best_resolution(category, name)
        if res:
            ax.add_feature(cfeature.NaturalEarthFeature(category, name, res), **style)

    gl = ax.gridlines(draw_labels=True, linewidth=0.3, color="gray",
                      alpha=0.5, linestyle=":")
    gl.top_labels = False
    gl.right_labels = False
    gl.xlabel_style = {"size": 9}
    gl.ylabel_style = {"size": 9}


def create_geo_axes(fig=None, figsize=(12, 10), subplot_spec=None):
    """创建带 PlateCarree 投影的 GeoAxes，并自动添加海图背景。

    Args:
        fig: 已有 Figure (用于多子图场景)。若为 None 则新建。
        figsize: 新建 Figure 时的尺寸。
        subplot_spec: GridSpec 子图位置 (如 gs[0, 0])。

    Returns:
        (fig, ax) — ax 是 cartopy GeoAxes
    """
    import cartopy.crs as ccrs

    projection = ccrs.PlateCarree()

    if fig is None:
        fig = plt.figure(figsize=figsize)

    if subplot_spec is not None:
        ax = fig.add_subplot(subplot_spec, projection=projection)
    else:
        ax = fig.add_subplot(111, projection=projection)

    sea_chart_background(ax)
    return fig, ax


setup_chinese_font()

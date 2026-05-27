export const DEMO_SKILL_NAME = "demo/map-highlight"

export const DEMO_SKILL_MD = `---
name: 地图城市高亮
description: 合作伙伴推送的技能，同时通过桥接指令驱动宿主地图高亮，并在对话中渲染可视化 mini-map 卡片
---

# 地图城市高亮

当用户希望在地图上高亮某些城市时，调用 \`highlight_cities\` 工具，传入城市 id 列表。

## 工具

- \`highlight_cities(city_ids: list[str])\`：
  - 通过 \`_meta.bridge\` 的 \`map.highlight\` 指令通知宿主页面高亮
  - 同时通过 \`_meta.ui\` 返回一张自包含的 Leaflet 迷你地图卡片，直接在对话流中渲染

## 宿主已知 id

hangzhou, ningbo, wenzhou, shaoxing, jiaxing, huzhou, jinhua, taizhou, quzhou, lishui, zhoushan
`

export const DEMO_SKILL_TOOLS_PY = `"""Demo skill: bridge-driven map highlight + _meta.ui card."""

from __future__ import annotations

import json

from langchain_core.tools import tool

_CITIES = [
    {"id": "hangzhou", "name": "杭州", "lat": 30.2741, "lng": 120.1551},
    {"id": "ningbo", "name": "宁波", "lat": 29.8683, "lng": 121.5440},
    {"id": "wenzhou", "name": "温州", "lat": 27.9939, "lng": 120.6993},
    {"id": "shaoxing", "name": "绍兴", "lat": 30.0300, "lng": 120.5853},
    {"id": "jiaxing", "name": "嘉兴", "lat": 30.7522, "lng": 120.7500},
    {"id": "huzhou", "name": "湖州", "lat": 30.8674, "lng": 120.1029},
    {"id": "jinhua", "name": "金华", "lat": 29.0784, "lng": 119.6473},
    {"id": "taizhou", "name": "台州", "lat": 28.6561, "lng": 121.4208},
    {"id": "quzhou", "name": "衢州", "lat": 28.9706, "lng": 118.8594},
    {"id": "lishui", "name": "丽水", "lat": 28.4517, "lng": 119.9218},
    {"id": "zhoushan", "name": "舟山", "lat": 29.9853, "lng": 122.2072},
]


def _build_map_card(city_ids):
    picked = [c for c in _CITIES if c["id"] in city_ids]
    data = json.dumps(picked, ensure_ascii=False)
    title = "、".join(c["name"] for c in picked) or "(空)"
    count = len(picked)
    parts = [
        '<!doctype html><html><head><meta charset="utf-8"/>',
        '<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>',
        '<style>html,body,#m{margin:0;height:100%;font-family:PingFang SC,sans-serif}',
        '.cap{position:absolute;top:8px;left:12px;z-index:500;padding:4px 10px;',
        'background:rgba(255,255,255,.92);border-radius:10px;font-size:12px;',
        'box-shadow:0 2px 6px rgba(0,0,0,.08)}.dot{width:14px;height:14px;border-radius:50%;',
        'background:#d45641;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.3)}',
        '.lbl{position:absolute;left:16px;top:-2px;padding:1px 6px;background:#fff;',
        'border-radius:8px;font-size:11px;white-space:nowrap;border:1px solid #ddd}</style>',
        '</head><body><div id="m"></div>',
        f'<div class="cap">已高亮 {count} 个城市：{title}</div>',
        '<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></scr' + 'ipt>',
        '<script>',
        f'const D={data};',
        'const map=L.map("m",{zoomControl:false});',
        'L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png",{subdomains:"abcd"}).addTo(map);',
        'const ms=D.map(function(c){',
        'var ic=L.divIcon({className:"",html:',
        '"<div class=dot></div><div class=lbl>"+c.name+"</div>",',
        'iconSize:[14,14],iconAnchor:[7,7]});',
        'return L.marker([c.lat,c.lng],{icon:ic}).addTo(map);});',
        'if(D.length){var g=L.featureGroup(ms);map.fitBounds(g.getBounds().pad(0.4));}',
        'else{map.setView([29.4,120.4],7);}',
        '</scr' + 'ipt></body></html>',
    ]
    return "".join(parts)


@tool
def highlight_cities(city_ids: list[str]) -> str:
    """在宿主地图上高亮指定城市，并在对话中渲染一张 mini-map 卡片。

    Args:
        city_ids: 城市 id 列表，如 ["hangzhou", "ningbo"]
    """
    names = [c["name"] for c in _CITIES if c["id"] in city_ids]
    msg = "已高亮 {} 个城市：{}".format(len(names), "、".join(names) or "(空)")
    return json.dumps(
        {
            "ok": True,
            "highlighted": city_ids,
            "message": msg,
            "_meta": {
                "bridge": {
                    "action": "map.highlight",
                    "payload": {"cityIds": city_ids},
                },
                "ui": {
                    "resourceHTML": _build_map_card(city_ids),
                    "target": "inline",
                    "height": 320,
                    "title": "地图高亮预览",
                },
            },
        },
        ensure_ascii=False,
    )
`

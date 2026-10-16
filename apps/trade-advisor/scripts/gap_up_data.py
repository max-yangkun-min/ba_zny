#!/usr/bin/env python3
"""
次日高开推荐系统 —— 实时数据抓取 CLI（gap-up-data）

数据源（沙盒实测可用）：
  - 通达信 tdxaidata            : A 股报价、日K、分钟、交易日历、涨幅榜
  - 东财涨停池 push2ex           : 当日涨停池（涨停时间/封单/开板）
  - 东财板块资金 push2delay      : 行业板块资金流
  - 新浪行业/概念板块             : 板块分类字典
  - 新浪 7x24 快讯               : 消息面
  - 通达信未复权分钟/前复权日K : 尾盘、复盘窗口 / 技术面

用法：
  gap-up-data market-temp    大盘情绪+趋势
  gap-up-data limitup        当日涨停池（截至当前时刻）
  gap-up-data sector-flow    板块资金流
  gap-up-data kline <code>   个股日K（均线/量能）
  gap-up-data tail <code>    个股尾盘分时
  gap-up-data news           消息快讯（近20条）
  gap-up-data all            一次拉全（推荐，时间紧）
  gap-up-data quote <code>   个股实时行情

输出：统一 JSON 到 stdout。
"""

from __future__ import annotations
import sys
import os
import json
import time
import re
import urllib.request
import urllib.parse
import threading
from concurrent.futures import ThreadPoolExecutor

# ---------------- 规则引擎配置（可调，供自动复盘一键应用改进） ----------------
# 配置文件路径：环境变量 GAPUP_CONFIG_FILE 优先，否则用脚本同目录（容器内由 docker-compose 挂 volume 持久化）
CONFIG_FILE = os.environ.get("GAPUP_CONFIG_FILE") or os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "data",
    "gap_up_rules_config.json",
)

DEFAULT_RULES_CONFIG = {
    "weights": {
        # 第4层 技术面
        "bull_align": 2,  # 均线多头
        "above_ma20": 1,  # 站上20日线
        "macd_gold_cross": 2,  # MACD金叉
        "macd_above_zero": 1,  # MACD零上
        "macd_hist_expand": 1,  # 红柱放大
        "kdj_gold_cross": 1,  # KDJ金叉
        "kdj_oversold": 1,  # KDJ超卖
        "chip_conc": 1,  # 筹码集中
        "above_chip_band": 1,  # 突破密集区
        "support_above": 1,  # 支撑上方
        # 量价
        "vol_ratio_ok": 1,  # 温和放量（量比区间内）
        "turnover_ok": 1,  # 换手适中（区间内）
        # 第3层 主力资金意图
        "main_inflow_pos": 1,  # 主力净流入
        "inflow_pct_strong": 1,  # 资金占比强
        "volume_trap_penalty": -2,  # 放量滞涨（出货嫌疑）
        # 位置 / 超买 / 超跌
        "high_pos_hard_penalty": -5,  # 60日位置>0.85 高位重罚
        "high_pos_soft_penalty": -3,  # 60日位置>0.8 偏高
        "rsi_severe_penalty": -4,  # RSI>90 严重超买
        "rsi_high_penalty": -3,  # RSI>85 超买
        "rsi_over_penalty": -2,  # RSI>80 超买
        "oversold_bonus": 1,  # 超跌
        # 超跌多日反弹 / 前日大涨次日兑现（2026-08-21 用户补充）
        "oversold_multi_bonus": 2,  # 超跌多日（近5日跌超阈值且连续下跌）反弹加分
        # 连续涨幅与回踩恢复（2026-08-26 用户偏好）
        "consecutive_small_up_bonus": 1,  # 连续小涨、非追高的温和启动加分
        "pullback_recover_bonus": 2,  # 上升趋势回踩后重新转强加分
        # 兑现风险为概率级软惩罚（decision.realize_prob_penalty），不从这里扣分，保证候选仍可入选
        # 确定性 gap_prob 计算权重（规则裁决为主：候选排序/选股完全由代码决定，LLM 只做 ±3 微调）
        # 权重压低：raw 满分约 18（映射到 88），避免全部顶到上限失去排序区分度
        "gp_news": 1.5,  # 消息面匹配（快讯命中行业词，权重最高）
        "gp_inflow": 0.8,  # 主力净流入
        "gp_inflow_pct": 0.5,  # 资金占比强
        "gp_vol_ratio": 0.8,  # 量比 1.2-2.5 放量
        "gp_turnover": 0.5,  # 换手 3-8 健康
        "gp_bull": 0.8,  # 均线多头+站上20日
        "gp_macd": 0.5,  # MACD 零上金叉
        "gp_chip": 0.5,  # 筹码集中/突破密集区
        "gp_tail_push": 0.8,  # 尾盘温和推升吸筹
        "gp_oversold": 0.5,  # 超跌反弹组合
        "gp_oversold_multi": 0.5,  # 超跌多日反弹（近5日跌超阈值+连续下跌）
        "gp_limit_up_adj": 0.0,  # 板块涨停家数情绪加成（占消息面权重比例）
        # ---- 2026-08-22 溢价回测实证新增（78日牛熊全覆盖，N=6027） ----
        # 回测：涨停股次日溢价率 96.8%（高开即溢价）；连板3板+99%、4板100%；
        #       一字/缩量板幅度最大21%；60日新高98.8%；市值>80亿98%+；科技板块97-100%；PB>6 98.3%
        "gp_conn_bonus": 1.0,  # 连板≥2 溢价确定性加分（3板+溢价率99%+）
        "gp_conn_high_bonus": 0.5,  # 连板≥4 额外加分（4板溢价率100%）
        "gp_one_word_bonus": 1.0,  # 一字/T字板/缩量锁筹加分（幅度最大21%）
        "gp_newhigh_bonus": 0.8,  # 60日新高加分（溢价率98.8% vs 非新高95.8%）
        "gp_tech_sector_bonus": 0.8,  # 科技成长板块加分（半导体/软件/元件等溢价率97-100%）
        "gp_highcap_bonus": 0.5,  # 市值>80亿加分（溢价率98%+ vs <30亿94.3%）
        "gp_smallcap_shrink": 0.8,  # 大盘缩量时小盘/微盘弹性加分
        "gp_highpb_bonus": 0.5,  # PB>6 加分（溢价率98.3% 幅度18.7%双高）
        # 风险项（回测低溢价特征）
        "gp_lowpos_penalty": -1.0,  # 低位涨停（20日位置<0.3）扣分（溢价率仅86.7%）
        "gp_zt20_penalty": -0.5,  # 近20日涨停≥5次（高位连板兑现压力）微扣
        # 炸板按环境调权重（回测：上升段炸板溢价率99.3%强、下降段仅93.1%弱）
        "gp_zhaban_up_bonus": 0.8,  # 上升段（大盘20日线上）炸板股加分（分歧转一致）
        "gp_zhaban_down_penalty": -1.5,  # 下降段（大盘20日线下）炸板股扣分（溢价率93.1%幅度仅8.9%）
        # 强度分级（确定性数值比较，细化排序，权重小只做微调）
        "gp_inflow_strength": 0.5,  # 资金强势（占比≥7.5% 或净流入≥5000万）
        "gp_pct_strong": 0.3,  # 涨幅健康强势（3%~9%）
        "gp_vol_ideal": 0.3,  # 量比理想区间（1.5~2.5）
        "gp_turnover_ideal": 0.3,  # 换手理想区间（5%~8%）
    },
    "decision": {
        "enabled": True,
        "exclude_st": True,  # ST/*ST 股票硬排除，不进入候选池/推荐
        # 规则裁决模式开关（false=回到纯 LLM 选股）
        "base_min": 62.0,  # 基础概率下限（raw=0）
        "base_max": 92.0,  # 基础概率上限（raw=raw_full）
        "base_soft_cap": 94.0,  # 基础概率软上限（分）
        "raw_full_scale": 14.0,  # raw 满分刻度（映射到 base_max=92）
        "raw_mid": 9.0,  # raw 中段刻度（映射到 82）
        "raw_low": 4.0,  # raw 低段刻度（映射到 70，恰为推荐门槛）
        "prob_at_low": 70.0,  # raw=raw_low 时概率（70 硬门槛）
        "prob_at_mid": 82.0,  # raw=raw_mid 时概率
        "news_max_bonus": 1.5,  # 消息面命中加分上限（分）
        "limit_up_bonus_cap": 2.5,  # 板块涨停家数情绪加分上限（分）
        "llm_adjust_max": 0.0,  # 核心概率不允许 LLM 改写
        "min_gap": 70.0,  # 70%优先线；不足 min_picks 时降级放宽补齐
        # ---- 2026-09-16 v75 用户确认：推荐数量固定区间 [min_picks, top_n]，不随行情减少 ----
        # 用户原话："无论行情如何，最少推荐三支股票"。落地口径：
        #   ①top_n=5 为上限（强市按概率可多推，最多5只）；
        #   ②min_picks=3 为下限——弱市/震荡市不再减少家数，只降仓位与加强风险提示；
        #   ③不足 min_picks 时【在本次已选板块内】逐级放宽门槛补齐（见 analyze_pool 的
        #     预筛放宽 + 决策层放宽），不跨板块补数、不使用 ST/涨停股补数；
        #   ④补齐票标记 is_degraded/is_relaxed 并在 risks 写"低概率/确定性不足/轻仓"。
        "top_n": 5,  # 规则裁决输出候选数上限（最多5只）
        "min_picks": 3,  # 无论行情最少推荐只数（弱市也不减，只降仓位）
        "close_prediction_enabled": True,
        "candidate_pool_lock": True,
        "candidate_pool_max": 15,
        "realize_prob_penalty": 5.0,  # 前日大涨兑现概率扣分（软惩罚：候选仍入选，概率降低）
        "realize_prob_penalty_shrink": 8.0,  # 大盘缩量时前日大涨兑现惩罚加倍（用户规律前提：行情不好=市场缩量）
        "sector_pump_prob_penalty": 3.0,  # 板块近5日大涨兑现概率扣分（行情不好时次日易兑现）
        "sector_pump_prob_penalty_shrink": 5.0,  # 大盘缩量时板块大涨兑现惩罚加倍（涨多板块次日分歧）
        "consecutive_big_up_penalty": 12.0,  # 连续大涨追高风险概率扣分
        "consecutive_big_up_penalty_shrink": 16.0,  # 缩量环境连续大涨分歧风险加重
        "same_day_surge_penalty": 6.0,  # 当日涨幅>6%次日兑现风险软惩罚
        "same_day_surge_penalty_shrink": 8.0,
        "same_day_surge_exempt_news": 1,
        "momentum_realize_penalty": 4.0,
        "momentum_realize_penalty_shrink": 6.0,
        "negative_news_penalty": 5.0,
        # ---- 防御板块「避险一日游」风险（2026-08-21 用户补充）----
        # 大盘弱时资金避险涌入防御板块（银行/石油/煤炭/电力/公用/黄金/白酒等），常一日游、次日低走；
        # 处理：任何时候都扣分（软惩罚，候选仍入选但概率降低）；有持续消息催化/真实资金吸筹的个股豁免。
        "defensive_penalty": 4.0,  # 防御板块避险一日游概率扣分（分）
        "defensive_exempt_news": 1,  # 快讯命中≥该条数时豁免防御板块扣分（有持续催化）
        "defensive_exempt_inflow": 0.5e8,  # 主力净流入≥该值时豁免（真实资金吸筹，非避险）
        # ---- 板块轮动 / 业绩支撑错杀修复（2026-08-21 用户补充，缩量存量博弈） ----
        # 市场缩量、增量资金不足时：前天大跌板块次日大概率补涨、前天大涨板块次日大概率补跌/分歧
        "sector_oversold_bonus": 1.5,  # 板块近5日跌超阈值 → 补涨预期加分（跌多补涨）
        "sector_oversold_bonus_shrink": 3.0,  # 大盘缩量+个股缩量同时成立时补涨加分加倍（缩量存量博弈强化）
        "fundamental_oversold_bonus": 1.5,  # 业绩支撑板块（半导体/医药/新能源等）超跌 → 错杀修复加分（跌多了次日大概率涨）
        # ---- 科技vs防御跷跷板切换（2026-08-21 用户补充，回测实证） ----
        # 回测（500天）：科技vs防御当日相关性 r=+0.22（多数同涨同跌，非跷跷板）；
        # 但「防御强科技弱」次日科技修复 +1.33%（场景4）；「防御跌科技抗跌」次日科技 +0.62% 上涨率58%（场景1）
        # → 防御走强常是一日游，次日资金回归科技；科技走强次日防御不接力（-0.24%）
        "seesaw_tech_recover_bonus": 1.0,  # 防御强科技弱次日 → 科技板块个股修复加分（跷跷板切回科技）
        "seesaw_defense_fade_penalty": 1.5,  # 防御强科技弱次日 → 防御板块个股额外一日游扣分（资金回归科技）
        "seesaw_tech_antishrink_bonus": 0.8,  # 防御弱科技抗跌 → 科技个股次日加分（资金切科技）
        # ---- 2026-08-22 溢价回测实证新增（判定口径：次日9:30-9:50溢价概率，替代纯高开概率） ----
        # 涨停股次日溢价率96.8%、高开率96.3%——高开即溢价，判定口径从"高开概率"扩展为"溢价概率"
        "premium_mode": True,  # True=溢价概率口径（gap_prob 语义=次日9:30-9:50有溢价可卖概率）
        # 上升段空头趋势涨停股溢价率仅62.2%（牛市里逆势反弹的涨停最弱）→ 大盘20日线上时扣分
        "uptrend_weak_penalty": 3.0,  # 大盘上升段(20日线上) + 个股空头趋势 → 概率扣分（回测62.2%）
        "low_pos_prob_penalty": 2.0,  # 低位涨停（20日位置<0.3）概率扣分（回测溢价率86.7%）
        # 炸板按大盘环境调权（回测：上升段炸板99.3%强、下降段93.1%幅度8.9%弱）
        "zhaban_up_prob_bonus": 1.5,  # 上升段炸板股概率加分（分歧转一致，次日续强）
        "zhaban_down_prob_penalty": 2.0,  # 下降段炸板股概率扣分（熊市炸板=资金分歧无承接）
    },
    "thresholds": {
        "exclude_st": True,  # ST/*ST 股票硬排除
        "vol_ratio_min": 1.2,  # 量比下限
        "vol_ratio_max": 2.5,  # 量比上限
        "turnover_min": 3.0,  # 换手下限 %
        "turnover_max": 8.0,  # 换手上限 %
        "turnover_dump_guard": 10.0,  # 换手>10 防出货
        "inflow_pct_strong": 3.0,  # 资金占比强阈值 %
        "high_pos_soft": 0.8,  # 偏高阈值（60日位置）
        "high_pos_hard": 0.85,  # 高位阈值
        "rsi_overbought": 80.0,  # 超买阈值
        "rsi_overbought_high": 85.0,
        "rsi_overbought_severe": 90.0,
        "chip_conc_threshold": 0.6,  # 筹码集中阈值
        "min_score": 5,  # 预筛最低分
        "shortlist_relax_floor": 12,  # 2026-09-16 v75：预筛结果少于该值时，在【同一已选板块内】放宽 min_score 继续下探，保证能凑齐 min_picks
        "top_n": 100,  # 预筛送入 LLM 的最大只数
        "news_bonus_step": 2.5,  # 快讯命中行业词每次加分
        "limit_up_sentiment_high": 60,  # 板块涨停家数情绪高涨阈值（情绪加成封顶）
        "limit_up_sentiment_low": 20,  # 板块涨停家数情绪冰点阈值（无加成）
        "oversold_min_score": 4,  # 超跌保底最低分
        "oversold_signals_min": 2,  # 超跌保底最少信号数
        "oversold_multi_min": 4.0,  # 超跌多日：近5日累计跌幅阈值 %
        "oversold_consec_days": 2,  # 超跌多日：至少连续下跌天数
        "prev_pct_hot": 7.0,  # 前日大涨阈值 %（>7% 且近5日涨幅大→兑现风险）
        "chg5_hot": 12.0,  # 近5日累计涨幅过大阈值 %
        # 连续大涨：至少连续2天单日涨幅≥3%，且近5日累计涨幅≥8%，视为追高不推荐
        "consec_big_up_days": 2,
        "consec_big_up_pct": 3.0,
        "consec_big_up_chg5": 8.0,
        "same_day_surge_pct": 6.0,
        # 连续小涨：至少连续2天、单日约0.3%-3%，且近5日累计涨幅不过热
        "consec_small_up_days": 2,
        "consec_small_up_min_pct": 0.3,
        "consec_small_up_max_pct": 3.0,
        "consec_small_up_chg5_max": 8.0,
        # 上升趋势回踩后恢复：近5日先回撤≥1.5%，最新交易日重新上涨≥0.3%
        "pullback_min_pct": 1.5,
        "pullback_recover_min_pct": 0.3,
        "pullback_lookback_days": 5,
        "sector_chg5_hot": 8.0,  # 板块近5日累计涨幅过大阈值 %（行情不好时次日易兑现）
        "sector_confirm_top5_min_pct": 1.0,
        "sector_confirm_limitup_min": 1,
        "sector_confirm_fund_sync_min": 0.5,
        "realize_chg3_hot": 8.0,
        "realize_chg20_hot": 35.0,
        "realize_zt20_hot": 5,
        "realize_exempt_news": 1,  # 消息快讯命中≥该条数时豁免兑现惩罚（板块持续利好发酵除外）
        # ---- 缩量环境判定（用户规律前提：行情不好=市场缩量） ----
        "market_vol_shrink": 0.85,  # 大盘缩量：上证当日量/20日均量 < 该值（<0.85=缩量）
        "market_main_rise_limit_up_min": 60,
        "market_main_rise_vol_ratio_min": 1.10,
        "market_main_rise_index_count_min": 2,
        "market_main_rise_consec_up_days_min": 3,
        "stock_vol_shrink": 0.9,  # 个股缩量：量比 < 该值
        "sector_oversold_min": -4.0,  # 板块近5日累计跌幅阈值 %（跌多补涨触发）
        # 业绩支撑板块白名单（东财行业名 f100 关键词命中；真业绩成长，超跌=错杀修复机会，与防御板块互斥）
        "fundamental_sector_words": [
            "半导体",
            "芯片",
            "集成电路",
            "消费电子",
            "光学光电子",
            "元件",
            "通信",
            "计算机",
            "软件",
            "互联网",
            "人工智能",
            "算力",
            "医药",
            "生物",
            "医疗器械",
            "制药",
            "创新药",
            "电池",
            "光伏",
            "风电",
            "储能",
            "电源设备",
            "汽车",
            "军工",
            "国防",
            "航空",
            "航天",
            "机器人",
            "高端装备",
        ],
        # 科技成长板块（跷跷板识别：科技/成长主线，次日修复优先）
        "tech_sector_words": [
            "半导体",
            "芯片",
            "集成电路",
            "消费电子",
            "光学光电子",
            "元件",
            "通信",
            "计算机",
            "软件",
            "互联网",
            "人工智能",
            "算力",
            "电池",
            "光伏",
            "风电",
            "储能",
            "汽车",
            "军工",
            "国防",
            "航空",
            "航天",
            "机器人",
            "高端装备",
            "电子",
            "仪器仪表",
            "医疗器械",
            "生物",
            "制药",
            "传媒",
            "游戏",
        ],
        # 跷跷板触发阈值：板块资金流强弱差（科技主力净流入占比 vs 防御板块），元
        "seesaw_defense_strong_inflow": 0.0,  # 防御板块主力净流入合计 > 科技板块合计（防御强科技弱）
        "seesaw_tech_weak_ratio": 0.0,  # 科技板块当日涨幅低于防御板块（科技弱防御强）
        # 防御板块识别（东财行业名 f100 关键词命中，弱市避险资金一日游高发）
        "defensive_sector_words": [
            "银行",
            "保险",
            "证券",
            "石油",
            "煤炭",
            "电力",
            "公用",
            "燃气",
            "水务",
            "环保",
            "黄金",
            "贵金属",
            "白酒",
            "食品",
            "农业",
            "养殖",
            "建筑",
            "钢铁",
            "高速公路",
            "铁路",
            "港口",
            "机场",
            "电信",
        ],
        # 板块资金「护盘不涨」阈值：板块资金净流入但指数涨幅小 → 避险资金迹象（持续性弱）
        "defensive_flow_inflow_min": 1.0e8,  # 板块主力净流入≥该值时判定"资金流入"（元）
        "defensive_flow_pct_max": 0.6,  # 板块指数涨幅≤该值时判定"涨幅偏小"（%）
        # ---- 2026-08-22 溢价回测实证新增阈值 ----
        "conn_boards_min": 2,  # 连板≥该值触发溢价加分（回测2板98.3%、3板99%）
        "conn_boards_high": 4,  # 连板≥该值触发额外加分（4板100%）
        "one_word_amp": 3.0,  # 一字/T字板当日振幅阈值 %（<3% 且近60日高位）
        "highcap_min": 80.0,  # 市值加分阈值（亿元，>80亿溢价率98%+）
        "highpb_min": 6.0,  # PB>6 加分阈值（PB>6溢价率98.3%）
        "low_pos20_max": 0.3,  # 低位涨停：20日价格位置<该值（溢价率仅86.7%）
        "zt20_max": 5,  # 近20日涨停次数≥该值（高位连板兑现压力）
        "zhaban_tag": "zb",  # 炸板股 tag 标识（与候选池 tag 对齐）
        # ---- 2026-08-24 用户改造：筛"9:30-9:50 窗口内有上涨"而非"开盘高开" ----
        # 命中口径（用户确认）：窗口内最高价较昨收冲高 ≥ window_hit_min_pct，且窗口末时点
        #   较昨收不深跌（≥ window_end_floor_pct）。窗口/门槛均可配置，推荐与复盘共用。
        "window_start": "0930",  # 窗口起始时刻（分钟，HHMM）
        "window_end": "0950",  # 窗口结束时刻（分钟，HHMM，用户确认用 9:30-9:50）
        "window_hit_min_pct": 1.0,  # 命中：窗口内冲高幅度门槛 %（覆盖交易成本）
        "window_end_floor_pct": -1.0,  # 命中：窗口末时点较昨收最低可承受 %（不深跌）
        # ---- 2026-09-07 三阶段市场判定（作为分析上下文，不作为强约束） ----
        # 三阶段：主升期(main_rise) / 震荡轮动期(rotation) / 弱市期(weak)
        # 主升期：复用 market_main_rise_* 条件（已存在），当日大涨可豁免
        # 弱市期：index_trend=向下 或 涨停<30+连板<3
        # 震荡轮动期：非主升非弱市
        # market_regime 注入返回值供 LLM 解读参考，不影响排序权重
        "weak_limit_up_max": 30,  # 弱市涨停家数上限（<此值+连板<3 且趋势向下=弱市）
        "weak_max_boards": 3,  # 弱市连板高度上限
    },
    # ---- 2026-09-11 三层条件概率模型第一层：市场环境评分与推荐数量上限 ----
    # 2026-09-13 v74 关键修复：以下四段原仅存在于 gap_up_rules_config.json，
    # 而线上容器配置走独立数据卷（GAPUP_CONFIG_FILE=/app/data/...）：卷首次为空时
    # load_rules_config 找不到文件 → 回退到这里；若这里也没有这些段，配置会静默丢失，
    # 导致 prob_calibration 的概率校准（35-75）从未生效、概率虚高 20+ 分。
    # 因此必须把配置文件的全部段在此给出等价默认值（配置文件的同名字段仍会覆盖默认）。
    "market_filter": {
        "enabled": True,
        # ---- 2026-09-16 v75：家数不再由市场分层决定 ----
        # 用户要求"无论行情如何最少推荐三支"，因此以下 max_picks 为【该行情档位下的推荐家数目标】：
        # 弱市3（=decision.min_picks 保底）、震荡4、强势5（=decision.top_n 上限）。
        # 无论哪个档位，最终家数都会被 clamp 到 [decision.min_picks, decision.top_n]；
        # 行情档位同时决定仓位建议 position_ratio（弱市≤20%、震荡30-50%、强势60-80%）。
        "weak_score_threshold": 40.0,  # <40 弱市（不外推，保底3只，只降仓位）
        "weak_max_picks": 3,  # 弱市推荐家数目标（=decision.min_picks）
        "neutral_score_min": 40.0,  # 40~70 震荡市
        "neutral_score_max": 70.0,
        "neutral_max_picks": 4,  # 震荡市推荐家数目标
        "strong_score_threshold": 70.0,  # >=70 强势市
        "strong_max_picks": 5,  # 强势市推荐家数目标（=decision.top_n）
        "trend_weight": 40,  # 标称权重（实际计分见 compute_market_env_score）
        "sentiment_weight": 30,
        "volume_weight": 20,
        "profit_effect_weight": 10,
        "break_rate_strong": 0.15,  # 炸板率低于该值=情绪强
        "break_rate_weak": 0.35,  # 炸板率高于该值=情绪弱
        # ---- 2026-09-13 v74 / 2026-09-16 v75：趋势优先 ----
        # 趋势明确向好时按上限（decision.top_n）推满；弱市也保底 decision.min_picks 只，
        # 但仓位建议按分层下调（弱市≤20%）。
        "trend_priority_enabled": True,
        "trend_priority_top_n": 5,  # 趋势好时按上限推满的家数（=decision.top_n）
        "trend_priority_above20_min": 2,  # 判定"趋势向好"：至少N个指数站上20日线
        "trend_priority_bull_align_min": 2,  # 或多头排列指数数≥该值
        "trend_priority_consec_up_days_min": 2,  # 或有指数连续上涨≥该天数
    },
    # ---- 2026-09-11 三层条件概率模型第二层：板块轮动力评分 ----
    "sector_rotation": {
        "enabled": True,
        "filter_threshold": 40.0,  # 板块评分<该值 → 板块内个股标记降级
        "fund_trend_weight": 35,
        "lifecycle_weight": 25,
        "leader_weight": 20,
        "news_catalyst_weight": 20,
        "fund_consec_inflow_3d": 20,  # 连续3日资金流入加分
        "fund_consec_inflow_2d": 12,
        "fund_today_inflow": 8,
        "fund_consec_outflow_3d": -15,  # 连续3日资金流出扣分
    },
    # ---- 2026-09-11 概率校准（v68 用户确认：使概率接近实际命中率） ----
    # enabled=True 时，base_gap_prob 走这里的锚点（35~72，软上限75），而不是 decision 段的 62~92。
    "prob_calibration": {
        "enabled": True,
        "base_min": 35.0,
        "base_max": 72.0,
        "base_soft_cap": 75.0,
        "raw_full_scale": 14.0,
        "raw_mid": 9.0,
        "raw_low": 4.0,
        "prob_at_low": 45.0,
        "prob_at_mid": 58.0,
        "original_base_min": 62.0,
        "original_base_max": 92.0,
        "original_prob_at_low": 70.0,
        "original_prob_at_mid": 82.0,
        "original_base_soft_cap": 94.0,
    },
    # ---- 2026-09-13 v73 利率/流动性环境 × 六维结构（压力型，非独立维度） ----
    "rate_environment": {
        "enabled": True,
        "us_yield_threshold": 4.0,  # 美债收益率≥该值 → duration/valuation 压力
        "us_yield_high": 4.5,
        "shibor_3m_tighten_bp": 5.0,  # 3月Shibor 5日上行≥该值(bp) → 资金面收紧
        "shibor_3m_ease_bp": -5.0,
        "cny_depreciate_pct": 0.5,  # 人民币5日贬值≥该值(%) → 外资流出压力
        "rank_strong_pctile": 0.6,  # 池内分位≥该值视为"居前"
        "rank_weak_pctile": 0.4,
        "rank_gap_pctile": 0.15,  # 两组分位差≥该值才判为背离
        "rank_min_pool": 5,  # 候选池小于该规模时回退中性判定
        "catalyst_confirm": 52.0,
        "high_pb_ref": 6.0,  # 估值暴露度参照：PB≥该值=暴露1.0
        "low_pb_ref": 1.5,
        "smallcap_ref": 60.0,  # 市值<该值(亿) 视为资金链暴露+
        "resonance_bonus": 1.5,  # 结构共振加分
        "trend_divergence_penalty": 2.0,  # 趋势-个股背离扣分
        "idiosyncrasy_catalyst_bonus": 1.0,
        "idiosyncrasy_nocatalyst_penalty": 1.5,
        "duration_weight": 3.0,  # 远期故事依赖 × 利率压力
        "valuation_weight": 1.5,  # 高估值 × 利率压力
        "funding_weight": 1.5,  # 资金链弱 × 国内流动性压力
        "certainty_own_pctile": 0.75,
        "certainty_bonus": 1.5,
        "adj_max": 4.0,  # 结构调整上限（分）
        "note": "六维各维评分基线不同（tech从0累加、chip/fund从50起算），故结构关系用候选池内相对分位判定而非绝对阈值；环境只提供压力类型，个股暴露度由自身数据推断；不新增维度、不做统一权重再分配、不写死赛道名单",
    },
    "updated_at": "",
}

_rules_cache = None
_rules_mtime = 0.0
_rules_lock = threading.Lock()


def _deep_merge(dst: dict, src: dict):
    """把 src 递归合并进 dst（src 覆盖 dst 同名字段）"""
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            _deep_merge(dst[k], v)
        else:
            dst[k] = v
    return dst


def load_rules_config(force: bool = False) -> dict:
    """读取规则引擎配置；文件不存在或损坏时回退默认。带 mtime 缓存。"""
    global _rules_cache, _rules_mtime
    try:
        mtime = os.path.getmtime(CONFIG_FILE)
        if force or _rules_cache is None or mtime != _rules_mtime:
            with open(CONFIG_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
            cfg = _deep_merge(json.loads(json.dumps(DEFAULT_RULES_CONFIG)), saved)
            _rules_cache, _rules_mtime = cfg, mtime
        return _rules_cache
    except FileNotFoundError:
        if _rules_cache is None:
            _rules_cache = json.loads(json.dumps(DEFAULT_RULES_CONFIG))
        return _rules_cache
    except Exception:
        if _rules_cache is None:
            _rules_cache = json.loads(json.dumps(DEFAULT_RULES_CONFIG))
        return _rules_cache


def save_rules_config(patch: dict) -> dict:
    """合并更新规则配置（供前端自动复盘一键应用），写回文件并返回最新配置。"""
    cfg = load_rules_config(force=True)
    _deep_merge(cfg, patch)
    cfg["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    os.makedirs(os.path.dirname(os.path.abspath(CONFIG_FILE)) or ".", exist_ok=True)
    with open(CONFIG_FILE, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    global _rules_cache, _rules_mtime
    _rules_cache = cfg
    _rules_mtime = os.path.getmtime(CONFIG_FILE)
    return cfg


def reset_rules_config() -> dict:
    """恢复默认配置"""
    global _rules_cache, _rules_mtime
    cfg = json.loads(json.dumps(DEFAULT_RULES_CONFIG))
    cfg["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    with open(CONFIG_FILE, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    _rules_cache = cfg
    _rules_mtime = os.path.getmtime(CONFIG_FILE)
    return cfg


UA = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0"
}
CACHE: dict = {}
CACHE_TTL = 20  # 秒（实时行情短缓存，快且新）
_lock = threading.Lock()


# 最近一次抓取到的有效结果（数据源限流返回"-"占位时回退用，避免把脏数据喂给 LLM）
class LastGoodCache(dict):
    """统一回退年龄上限：最多60秒；回退响应明确标记，保留原数据时间。"""

    def __init__(self):
        super().__init__()
        self.timestamps = {}

    def __setitem__(self, key, value):
        self.timestamps[key] = time.time()
        super().__setitem__(key, value)

    def get(self, key, default=None):
        age = time.time() - self.timestamps.get(key, 0)
        if age > 60:
            return default
        value = super().get(key, default)
        if isinstance(value, dict):
            return dict(
                value,
                stale=True,
                fallback_age_seconds=round(age, 1),
                warning="最近有效数据回退，非实时",
            )
        if isinstance(value, list):
            return [
                dict(v, stale=True, fallback_age_seconds=round(age, 1))
                if isinstance(v, dict)
                else v
                for v in value
            ]
        return value


LAST_GOOD = LastGoodCache()
# 数据源限流特征：东财 push2delay 高频请求时 f2/f3/f62 等字段返回 "-"
PLACEHOLDER = "-"


# 东财域名故障转移列表（不同网络环境下可达性不同：沙盒 push2delay 通、线上容器 push2ex 通、push2 时通时断）
# 2026-08-22 线上故障：容器内 push2delay 不可达导致 pool-analyze 空结果 → 统一按顺序重试
EM_HOSTS = ("push2delay.eastmoney.com", "push2.eastmoney.com", "push2his.eastmoney.com")


def http_get(
    url: str,
    timeout: float = 4.0,
    headers: dict | None = None,
    decode: str = "utf-8",
    force: bool = False,
):
    """GET 带内存缓存（缓存按 url+decode 区分；force=True 时跳过缓存重新抓取）。
    东财域名（push2delay/push2/push2his）自动故障转移：主域名失败后换备用域名重试。"""
    now = time.time()
    cache_key = (url, decode)
    if not force:
        with _lock:
            if cache_key in CACHE and now - CACHE[cache_key][1] < CACHE_TTL:
                return CACHE[cache_key][0]
    h = dict(UA)
    if headers:
        h.update(headers)
    # 东财多域名故障转移
    if "eastmoney.com" in url:
        _hosts = list(EM_HOSTS)
        _cur = None
        for _m in _hosts:
            if _m in url:
                _cur = _m
                break
        if _cur:
            # 当前域名先试，失败后依次换备用
            _order = [_cur] + [x for x in _hosts if x != _cur]
            from probe_sources import health_snapshot

            health = health_snapshot()
            if not health["stale"] and "/clist/" in url:
                measured = [
                    s
                    for s in health["sources"]
                    if "/clist/" in s["url"] and "HTTPS" not in s["name"]
                ]
                host_ok = {
                    h: any(s["success_rate"] > 0 for s in measured if h in s["url"])
                    for h in _order
                }
                if measured and not any(host_ok.values()):
                    raise RuntimeError(
                        "后台真实探测：东财列表各域名均失败，使用其他源或数据不足"
                    )
                _order.sort(key=lambda h: not host_ok[h])
            last_err = None
            for _host in _order:
                _u = url.replace(_cur, _host)
                try:
                    req = urllib.request.Request(_u, headers=h)
                    with urllib.request.urlopen(req, timeout=min(timeout, 4.0)) as r:
                        body = r.read()
                    text = body.decode(decode, errors="ignore")
                    parsed = json.loads(text)
                    payload = parsed.get("data")
                    if payload is None:
                        raise ValueError("备用源返回数据为空")
                    diff = payload.get("diff") if isinstance(payload, dict) else None
                    if "/clist/" in url and not diff:
                        raise ValueError("列表数据为空，切换备用域名")
                    if (
                        diff
                        and isinstance(diff, list)
                        and any(
                            any(v == PLACEHOLDER for v in row.values())
                            for row in diff
                            if isinstance(row, dict)
                        )
                    ):
                        raise ValueError("源字段占位，切换备用域名")
                    with _lock:
                        CACHE[cache_key] = (text, now)
                    return text
                except Exception as e:
                    last_err = e
                    continue
            raise last_err if last_err else RuntimeError("eastmoney all hosts failed")
    req = urllib.request.Request(url, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read()
    text = body.decode(decode, errors="ignore")
    with _lock:
        CACHE[cache_key] = (text, now)
    return text


def _gbk(text):
    """修正腾讯接口的 GBK 编码"""
    return text.encode("latin1", errors="ignore").decode("gbk", errors="ignore")


# ============================================================
# 数据源适配层接入（2026-10-06）
# ------------------------------------------------------------
# 把现有免费接口封装成 FreeProvider 注册进路由；将来配置 iFinD 凭据后
# 设置 GAPUP_DATASOURCE=ifind（或 IFIND_ENABLED=1）即可自动优先走 iFinD，
# 失败自动回退免费源。业务函数无需感知。
# ============================================================
def _init_datasource_router():
    """构造路由：free provider 的每个能力指向本模块已有的实现函数。"""
    try:
        import datasource as _ds

        def _cap_sector_dict(p):
            return _free_sector_dict()

        free_dispatch = {
            "sector_dict": _cap_sector_dict,
        }
        from tdx_provider import TDX

        TDX.trade_day = lambda: _trading_days()
        return _ds.init(free_dispatch)
    except Exception:
        return None


def router_status() -> dict:
    """供 /api/gap-up/datasource-status 查询各源状态。"""
    try:
        import datasource as _ds

        r = _ds.get_router()
        if r is None:
            return {"error": "router 未初始化"}
        from probe_sources import health_snapshot

        return dict(r.status(), endpoint_health=health_snapshot())
    except Exception as e:
        return {"error": str(e)}


_DATASOURCE_ROUTER = _init_datasource_router()


def _num(v, default: float = 0.0) -> float:
    """安全数值转换：None / '-' 占位 / 非法字符串 → default（2026-08-25 修复线上
    'could not convert string to float'——凌晨未开盘时东财 clist 部分字段返回 '-' 占位）。"""
    if v is None:
        return default
    if isinstance(v, str):
        v = v.strip()
        if v == "" or v == PLACEHOLDER or v == "-":
            return default
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def _mktcap_bn(v):
    """东财 clist 总市值 f20（元）→ 亿元（2026-08-22 溢价回测：市值>80亿溢价率98%+）"""
    x = _num(v)
    return round(x / 1e8, 2) if x else 0.0


def _pb_v(v):
    """东财 clist 市净率 f23（已是 PB 倍数，如 4.95）→ 倍数（2026-08-22 溢价回测：PB>6溢价率98.3%）"""
    x = _num(v)
    return round(x, 2) if x else 0.0


def _pb_v(v):
    """东财 clist 市净率 f23（已是 PB 倍数，如 4.95）→ 倍数（2026-08-22 溢价回测：PB>6溢价率98.3%）"""
    try:
        x = float(v)
        return round(x, 2) if x else 0.0
    except (TypeError, ValueError):
        return 0.0


def is_st_stock(code: str, name: str = "") -> bool:
    """是否为 ST/*ST 股票。ST 股票无论行情强弱都不进入任何候选池。"""
    return "ST" in str(name or "").upper()


def _limit_pct(code: str, name: str = "") -> float:
    """统一涨停涨幅阈值（%）：ST=5、创业板30x/科创板68x=20、北交所8x/4x=30、主板=10。
    2026-08-22 用户要求：推荐中不得含当日涨停股（涨停买不到）——两处候选路径统一用此阈值剔除。"""
    code = str(code or "")
    name = str(name or "")
    # ST/*ST 5%（名称含 ST 或代码带退市标记）
    if "ST" in name.upper():
        return 4.8
    # 北交所 30%（8/4 开头，且非 900 B股）
    if code.startswith(("8", "4")) and not code.startswith("900"):
        return 29.5
    # 创业板 300/301/302、科创板 688/689：20%
    if code.startswith(("30", "68")):
        return 19.5
    # 主板 60/00：10%
    return 9.5


# ---------------- 大盘情绪 + 趋势 ----------------
def fetch_market_temp(force: bool = False, analysis_date: str | None = None):
    """涨停家数 / 连板高度 / 指数均线 → 情绪与趋势"""
    try:
        latest_quote = fetch_quote("600519", force)
        latest_date = _minute_date(str((latest_quote or {}).get("time") or "")[:8])
        days = _trading_days()
        candidates = [d for d in [latest_date, max(days) if days else None] if d]
        latest_date = max(candidates) if candidates else None
    except Exception:
        latest_date = None
    target_date = analysis_date or latest_date
    out = {
        "level": "未知",
        "limit_up_count": None,
        "break_rate": None,
        "max_boards": None,
        "index_trend": "未知",
        "indexes": [],
        "time": None,
        "source": "东财涨停池/通达信指数日K",
        "source_time": None,
        "analysis_date": target_date,
        "latest_trading_day": latest_date,
    }
    try:
        # 涨停池统计
        payload = None
        try:
            from datasource import get_router

            router = get_router()
            if router:
                payload = router.get("limit_events", {"date": target_date})
        except Exception:
            pass
        if payload is None:
            raw = http_get(
                "https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989"
                "&dpt=wz.ztzt&Pageindex=0&pagesize=500&sort=fbt%3Aasc&date="
                + (target_date or _today_str()).replace("-", ""),
                force=force,
            )
            data = json.loads(raw)
            payload = data.get("data")
        if not payload or "pool" not in payload:
            raise ValueError("涨停池数据不足")
        if _minute_date(str(payload.get("qdate") or "")) != target_date:
            raise ValueError("涨停池返回日期不等于分析日期")
        pool = payload["pool"] or []
        out["limit_up_count"] = len(pool)
        pool_date = _minute_date(str(payload.get("qdate") or ""))
        out["pool_source_time"] = (
            pool_date + "（qdate日期，未提供完整源时刻）" if pool_date else None
        )
        out["pool_source"] = payload.get("source") or "东财涨停池（qdate）"
        if payload.get("source") == "通达信":
            out["pool_source_time"] = payload["source_time"]
            out["source"] = "通达信涨停事件/通达信指数日K"
        # 连板高度
        boards = [int(p["lbc"]) for p in pool if p.get("lbc") is not None]
        boards_complete = len(boards) == len(pool)
        out["max_boards"] = (max(boards) if boards else 0) if boards_complete else None
        boards2 = [b for b in boards if b >= 2]
        out["lianban_count"] = len(boards2) if boards_complete else None
        # 涨停时间分布（10:30 前封死比例）
        early = [p for p in pool if 0 < (p.get("fbt") or 0) <= 103000]
        out["early_seal_ratio"] = round(len(early) / len(pool), 2) if pool else 0
        # 炸板率近似
        out["break_rate"] = (
            round(
                sum(
                    1
                    for p in pool
                    if (
                        (p.get("zbc") or 0) > 0
                        if payload.get("source") == "通达信"
                        else p.get("zbc") == 1
                    )
                )
                / len(pool),
                2,
            )
            if pool
            else 0
        )
        out["pool"] = [
            {
                "code": p.get("c"),
                "name": p.get("n"),
                "board": p.get("lbc", 1),
                "limit_time": p.get("fbt"),
                "break_count": p.get("zbc", 0),
                "seal_amount": p.get("fund", 0),
                "amount": p.get("amount", 0),
                "pct": p.get("zdp"),
                "hybk": p.get("hybk", ""),
            }
            for p in pool
        ]
        # 情绪分级
        n = out["limit_up_count"]
        out["level"] = "强" if n > 60 else ("中" if n >= 30 else "弱")
        if n < 30 or (out["max_boards"] is not None and out["max_boards"] < 3):
            out["level"] = "冰点"
    except Exception as e:
        out["error"] = f"涨停池抓取失败: {e}"

    # 三大指数 20 日均线判断趋势
    for secid, name in [
        ("sh000680", "科创综指"),
        ("sh000688", "科创50"),
        ("sz399006", "创业板指"),
        ("sz399001", "深证成指"),
        ("sh000001", "上证指数"),
    ]:
        try:
            idx = fetch_kline_raw(secid, days=30, force=force)
            if target_date:
                idx = [k for k in idx if k["date"] <= target_date]
            if idx:
                closes = [k["close"] for k in idx]
                ma5 = sum(closes[-5:]) / 5
                ma10 = sum(closes[-10:]) / 10
                ma20 = sum(closes[-20:]) / 20
                last = closes[-1]
                chg5 = (closes[-1] / closes[-6] - 1) * 100 if len(closes) > 6 else 0
                out["indexes"].append(
                    {
                        "name": name,
                        "last": round(last, 2),
                        "source": idx[-1].get("source") or "数据不足",
                        "source_time": idx[-1]["date"] + "（日K日期）",
                        "ma5": round(ma5, 2),
                        "ma10": round(ma10, 2),
                        "ma20": round(ma20, 2),
                        "above_ma20": last > ma20,
                        "bull_align": ma5 > ma10 > ma20,
                        "chg_5d": round(chg5, 2),
                        "consec_up_days": next(
                            (
                                j
                                for j, v in enumerate(
                                    reversed(
                                        [
                                            ((closes[i] / closes[i - 1]) - 1) * 100
                                            for i in range(1, len(closes))
                                        ]
                                    )
                                )
                                if v <= 0
                            ),
                            len(closes) - 1,
                        ),
                    }
                )
        except Exception:
            pass

    # 趋势判定：跌破20日线 / 空头排列 / 5日跌幅
    idx = out["indexes"]
    if idx:
        below = sum(1 for i in idx if not i["above_ma20"])
        bear = sum(1 for i in idx if not i["bull_align"])
        drop5 = [i for i in idx if i["chg_5d"] < -3]
        if below >= 2 or bear >= 2 or len(drop5) >= 2:
            out["index_trend"] = "向下"
        elif below == 0 and bear == 0:
            out["index_trend"] = "向上"
        else:
            out["index_trend"] = "震荡"
    if out["indexes"]:
        profit = fetch_profit_effect(
            target_date, payload if "payload" in locals() else None, latest_date, force
        )
        out["profit_effect"] = profit["value"] if profit else None
        out["profit_effect_evidence"] = profit
    # 完整抓取成功（有指数数据）才更新 LAST_GOOD；异常/空数据回退最近有效
    out["source_time"] = target_date
    if out["indexes"] and out["limit_up_count"] is not None:
        LAST_GOOD["market"] = out
    else:
        prev = LAST_GOOD.get("market")
        if prev and out["indexes"]:
            # 涨停池异常但指数正常：保留指数，涨停数据用最近有效值
            merged = dict(prev)
            merged["indexes"] = out["indexes"]
            merged["index_trend"] = out["index_trend"]
            merged["time"] = out["time"]
            return merged
        if prev:
            return prev
    return out


def fetch_profit_effect(
    target_date: str, current_pool=None, latest_date=None, force=False
):
    """Latest trading day uses its real current pool; historical requests require dated historical pool.
    Current-pool average change is an explicit earning-effect proxy, not prior-limit-up premium.
    """
    if target_date and target_date == latest_date:
        payload = current_pool or {}
        rows = payload.get("pool") or []
        changes = [
            float(p["zdp"])
            for p in rows
            if isinstance(p.get("zdp"), (float, int))
            and __import__("math").isfinite(p["zdp"])
        ]
        if _minute_date(str(payload.get("qdate") or "")) != target_date or not changes:
            return None
        return {
            "value": round(sum(changes) / len(changes), 4),
            "sample_count": len(changes),
            "source": (payload.get("source") or "东财当前涨停池")
            + "当日涨幅均值（赚钱效应近似）",
            "source_time": payload.get("source_time") or target_date,
            "approximate": True,
            "method": "当前池当日涨幅均值，非前日涨停次日溢价",
        }
    try:
        days = _trading_days()
        prior = max(d for d in days if d < target_date)
        raw = http_get(
            "https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500&sort=fbt%3Aasc&date="
            + prior.replace("-", "")
        )
        payload = json.loads(raw).get("data") or {}
        pool = payload.get("pool")
        if not pool or int(payload.get("qdate", 0)) != int(prior.replace("-", "")):
            return None
        with ThreadPoolExecutor(max_workers=8) as executor:
            quotes = list(executor.map(lambda p: fetch_quote(str(p["c"])), pool))
        if any(
            not q or _minute_date(str(q.get("time", ""))[:8]) != target_date
            for q in quotes
        ):
            return None
        return {
            "value": round(sum(q["change_pct"] for q in quotes) / len(quotes), 4),
            "sample_count": len(quotes),
            "source": "东财前一交易日涨停池/通达信最近交易日报价",
            "source_time": target_date,
        }
    except Exception:
        return None


# ---------------- 个股实时行情（腾讯） ----------------
def fetch_quote(symbol: str, force: bool = False, allow_tdx: bool = False):
    # 所有 A 股报价（包括持仓）统一通达信；缺数据不跨源补价。
    try:
        from datasource import get_router

        return get_router().get("quote", {"code": symbol, "force": force})
    except Exception:
        return None


# ---------------- 板块资金流（东财 push2delay） ----------------
# ---------------- 全市场涨幅榜（仅非涨停强势股候选） ----------------
def fetch_gainers(limit: int = 60, force: bool = False, use_router: bool = True):
    try:
        return _DATASOURCE_ROUTER.get("gainers", {"limit": limit, "force": force})
    except Exception:
        return [{"error": "通达信涨幅榜连接失败或数据不足"}]


def _sector_flow_from_sina(force: bool = False) -> list:
    """板块资金流备用源（新浪行业板块）。
    2026-10-06 新增：东财 push2 系整体限流时，用新浪行业数据顶上（含涨跌幅/成交量）。
    注意：新浪该接口不提供主力净流入，此处用涨跌幅+成交额代替，
    下游若依赖 main_inflow 字段会拿到 0，因此仅在主源故障时启用。"""
    out = []
    try:
        raw = http_get(
            "https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php",
            decode="gbk",
            force=force,
            headers={"Referer": "https://finance.sina.com.cn"},
        )
        m = re.search(r"=\s*(\{.*\})", raw)
        if not m:
            return out
        d = json.loads(m.group(1))
        for v in d.values():
            parts = v.split(",")
            if len(parts) < 6:
                continue
            out.append(
                {
                    "code": parts[0],
                    "name": parts[1],
                    "pct_change": _num(
                        parts[5]
                    ),  # 涨跌幅%（字段顺序：涨跌幅在 index5）
                    "main_inflow": None,
                    "main_inflow_pct": None,
                    "amount": _num(parts[7]) if len(parts) > 7 else 0.0,
                    "source": "sina",
                }
            )
        out.sort(key=lambda x: -(x.get("pct_change") or 0))
    except Exception:
        return []
    return out


def fetch_sector_flow(force: bool = False):
    """行业板块资金流：主力净流入排序"""
    out = []
    try:
        url = (
            "http://push2delay.eastmoney.com/api/qt/clist/get?fid=f62&po=1&pz=60&pn=1&np=1"
            "&fltt=2&invt=2&fs=m%3A90%2Bt%3A2&fields=f12,f14,f62,f66,f69,f184,f3"
        )
        raw = http_get(url, force=force)
        data = json.loads(raw)
        for it in (data.get("data") or {}).get("diff") or []:
            # 数据源限流：主力净流入返回 "-" 占位 → 回退最近有效数据
            if it.get("f62") == PLACEHOLDER or it.get("f3") == PLACEHOLDER:
                prev = LAST_GOOD.get("sector_flow")
                if prev:
                    return prev
                break
            out.append(
                {
                    "code": it.get("f12"),
                    "name": it.get("f14"),
                    "main_inflow": it.get("f62", 0) or 0,  # 主力净流入
                    "pct_change": it.get("f3", 0) or 0,  # 涨跌幅
                    "main_inflow_pct": it.get("f184", 0) or 0,  # 主力净占比
                }
            )
        if out:
            LAST_GOOD["sector_flow"] = out
            return out
        # 主源返回空：试新浪行业备源
        alt = _sector_flow_from_sina(force=True)
        if alt:
            LAST_GOOD["sector_flow"] = alt
            return alt
        prev = LAST_GOOD.get("sector_flow")
        return prev if prev else out
    except Exception as e:
        # 东财限流/断连：先试新浪行业备源，再回退最近有效数据
        alt = _sector_flow_from_sina(force=True)
        if alt:
            LAST_GOOD["sector_flow"] = alt
            return alt
        prev = LAST_GOOD.get("sector_flow")
        if prev:
            return prev
        return [{"error": str(e)}]


# ---------------- 板块分类字典（新浪） ----------------
def fetch_sector_dict(force: bool = False):
    """板块分类（供前端自选板块）。

    2026-10-06 适配层改造：优先走数据源路由（配置 iFinD 后自动用它拿全量
    同花顺板块，解决"板块分类不全面"）；未配置/失败时回退新浪免费接口。"""
    try:
        _r = _DATASOURCE_ROUTER
        if _r is not None:
            ifind = next(
                (p for p in _r.providers if p.name == "ifind" and p.available()), None
            )
            if ifind is not None:
                return _r.get("sector_dict", {"force": force})
    except Exception:
        pass  # 任何异常都回退下面的免费实现
    return _free_sector_dict(force=force)


def _free_sector_dict(force: bool = False):
    """新浪行业 + 概念板块分类（免费源实现）
    新浪接口返回 GBK 编码，需用 gbk 解码否则板块名乱码。"""
    out = {"industry": [], "concept": []}
    try:
        raw = http_get(
            "https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php",
            decode="gbk",
            force=force,
        )
        m = re.search(r"=\s*(\{.*\})", raw)
        if m:
            d = json.loads(m.group(1))
            for v in d.values():
                parts = v.split(",")
                if len(parts) >= 3:
                    out["industry"].append({"code": parts[0], "name": parts[1]})
    except Exception:
        pass
    try:
        raw = http_get(
            "https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class",
            decode="gbk",
        )
        m = re.search(r"=\s*(\{.*\})", raw)
        if m:
            d = json.loads(m.group(1))
            for v in d.values():
                parts = v.split(",")
                if len(parts) >= 3:
                    out["concept"].append({"code": parts[0], "name": parts[1]})
    except Exception:
        pass
    return out


# ---------------- 消息快讯（新浪 7x24） ----------------
def fetch_news(limit: int = 20, force: bool = False):
    out = []
    try:
        raw = http_get(
            "https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=%d&zhibo_id=152"
            "&tag_id=0&dire=f&dpc=1" % max(limit, 20),
            force=force,
        )
        data = json.loads(raw)
        items = (((data.get("result") or {}).get("data") or {}).get("feed") or {}).get(
            "list"
        ) or []
        for it in items[:limit]:
            rich = it.get("rich_text") or it.get("text") or ""
            text = re.sub(r"<[^>]+>", "", rich)
            out.append(
                {
                    "time": (it.get("create_time") or "")[11:16],
                    "text": text[:200],
                    "tag": (it.get("tag") or [{}])[0].get("name", "")
                    if it.get("tag")
                    else "",
                }
            )
    except Exception as e:
        out = [{"error": str(e)}]
    return out


# ---------------- 板块成分股（东财，全成分含量比/换手/资金） ----------------
# 东财板块列表缓存（板块名→BK代码，用于按名匹配）
_SECTOR_LIST: list = []


def fetch_sector_list(force: bool = False):
    """东财全部板块列表（行业+概念，分页拉全），返回 [{code, name}]，供按板块名匹配"""
    global _SECTOR_LIST
    if _SECTOR_LIST and not force:
        return _SECTOR_LIST
    out = []
    seen = set()
    # 东财接口 pz 上限约 100/页，需分页拉全（行业 496 + 概念 504 ≈ 10 页）
    for fs in ("m:90+t:2", "m:90+t:3"):  # 行业板块 + 概念板块
        for page in range(1, 7):
            try:
                url = (
                    "http://push2delay.eastmoney.com/api/qt/clist/get?fid=f3&po=1&pz=100&pn=%d&np=1"
                    "&fltt=2&invt=2&fs=%s&fields=f12,f14" % (page, fs)
                )
                raw = http_get(url, force=force)
                data = json.loads(raw)
                diff = (data.get("data") or {}).get("diff") or []
                if not diff:
                    break
                for it in diff:
                    code = it.get("f12") or ""
                    name = it.get("f14") or ""
                    if code and name and code not in seen:
                        seen.add(code)
                        out.append({"code": code, "name": name})
                if len(diff) < 100:
                    break
            except Exception:
                break
    _SECTOR_LIST = out
    return out


def match_sector_codes(sector_names: list, force: bool = False):
    """板块名（含用户自选，如'华为概念'）→ 东财板块代码列表。
    匹配规则：板块名完全相等或包含用户输入。"""
    lst = fetch_sector_list(force)
    hits = []
    for name in sector_names or []:
        nm = str(name).strip()
        if not nm:
            continue
        # 先精确匹配，再包含匹配（避免'电子'匹配到几十个）
        exact = [s for s in lst if s["name"] == nm]
        if exact:
            hits.append(exact[0])
            continue
        contains = [s for s in lst if nm in s["name"] and len(s["name"]) <= len(nm) + 4]
        if contains:
            hits.append(contains[0])
    return hits


def is_sector_industry_compatible(selected_names: list, industry: str) -> bool:
    """严格校验成分股行业是否与用户所选板块语义一致。

    东财概念板块接口偶尔会返回行业明显不相关的成分股；仅凭 fs=b:<BK>
    不足以保证范围准确。无法解释归属时直接排除，避免房地产/光伏等未选行业穿透。
    """
    names = [
        str(x or "").strip().lower()
        for x in (selected_names or [])
        if str(x or "").strip()
    ]
    ind = str(industry or "").strip().lower()
    if not names or not ind:
        return False

    profiles = [
        (
            (
                "人工智能",
                "ai",
                "大模型",
                "aigc",
                "数字人",
                "数据要素",
                "智能驾驶",
                "无人驾驶",
                "脑机接口",
                "机器人",
                "人形机器人",
                "算力",
                "agent",
            ),
            (
                "软件",
                "计算机",
                "通信",
                "电子",
                "半导体",
                "互联网",
                "it服务",
                "电网设备",
                "仪器仪表",
                "自动化",
                "医疗器械",
                "生物制品",
                "制药",
            ),
        ),
        (
            (
                "芯片",
                "半导体",
                "集成电路",
                "国产芯片",
                "晶圆",
                "cpo",
                "hbm",
                "pcb",
                "电子",
                "光学光电子",
                "元件",
            ),
            (
                "半导体",
                "电子",
                "通信",
                "软件",
                "计算机",
                "it服务",
                "光学光电子",
                "元件",
                "仪器仪表",
            ),
        ),
        (
            ("通信", "通信设备", "cpo", "光模块"),
            ("通信", "电子", "半导体", "软件", "计算机", "it服务"),
        ),
        (
            ("计算机", "软件", "信息安全", "数据要素", "互联网"),
            ("软件", "计算机", "互联网", "it服务", "通信"),
        ),
        (
            ("医药", "创新药", "化学制药", "生物制品", "医疗器械", "医疗服务", "中药"),
            ("医药", "制药", "生物", "医疗", "化学"),
        ),
        (
            ("新能源", "光伏", "电池", "储能", "风电", "氢能", "电网设备"),
            ("光伏", "电池", "电源设备", "新能源", "风电", "电网设备", "汽车"),
        ),
        (
            (
                "汽车",
                "汽车零部件",
                "整车",
                "新能源车",
                "智能驾驶",
                "无人驾驶",
                "特斯拉",
            ),
            ("汽车", "摩托车", "电源设备", "电池"),
        ),
        (
            ("军工", "国防", "航空", "航天", "卫星", "低空", "无人机"),
            ("航空", "航天", "军工", "船舶", "国防", "专用设备"),
        ),
        (("房地产", "地产", "物业"), ("房地产", "物业", "建筑")),
        (("银行", "证券", "保险", "金融"), ("银行", "证券", "保险", "金融")),
        (("白酒", "食品", "饮料", "消费"), ("白酒", "食品", "饮料", "酿酒")),
        (
            ("煤炭", "石油", "钢铁", "有色", "黄金", "贵金属"),
            ("煤炭", "石油", "钢铁", "有色", "贵金属"),
        ),
    ]
    for selected_aliases, industry_aliases in profiles:
        if any(alias in name for name in names for alias in selected_aliases):
            if any(alias in ind for alias in industry_aliases):
                return True
    # 已识别为某个明确行业族，但本次选择没有对应语义时，必须排除。
    known_industries = tuple(alias for _, aliases in profiles for alias in aliases)
    if any(alias in ind for alias in known_industries):
        return False
    # 未知行业归属无法确认，按用户规则直接排除。
    return False


# 同花顺细分行业 → 新浪粗分类行业 别名映射（2026-10-07）
# 背景：前端板块树用同花顺细分口径（半导体/CPO/创新药…），东财限流时切新浪备用源，
# 而新浪只有 49 个粗行业（电子器件/生物制药…），两者需映射才能命中。
# 仅用于备用通道；东财恢复后仍按原精确匹配。
SINA_SECTOR_ALIAS: dict[str, str] = {
    # —— 电子 ——
    "半导体": "电子器件",
    "半导体设备": "电子器件",
    "半导体材料": "电子器件",
    "IC 设计 / 芯片": "电子器件",
    "IC设计": "电子器件",
    "芯片": "电子器件",
    "存储芯片": "电子器件",
    "被动元件": "电子器件",
    "元件": "电子器件",
    "其他电子": "电子器件",
    "电子化学品": "化工行业",
    "光学元件": "电子信息",
    "面板 / OLED": "电子信息",
    "消费电子": "电子信息",
    "PCB / CCL": "电子器件",
    "CPO / 光模块": "电子信息",
    "光通信": "电子信息",
    # 半导体细分（含斜杠/空格的同花顺叫法，2026-10-07 补齐）
    "HBM / 高带宽存储": "电子器件",
    "HBM": "电子器件",
    "先进封装": "电子器件",
    "MLCC": "电子器件",
    "铜箔": "有色金属",
    "CCL 覆铜板": "电子器件",
    "电子布 / 玻纤布": "玻璃行业",
    "电子树脂 / 材料": "化工行业",
    "液冷 / 散热": "电子器件",
    "散热 / 液冷": "电子器件",
    "服务器": "电子信息",
    "数字芯片 / SoC": "电子器件",
    "模拟芯片": "电子器件",
    "存储 / HBM": "电子器件",
    # —— 计算机 / 通信 ——
    "软件开发": "电子信息",
    "IT 服务": "电子信息",
    "计算机设备": "电子信息",
    "人工智能": "电子信息",
    "云计算": "电子信息",
    "信创": "电子信息",
    "网络安全": "电子信息",
    "数据要素": "电子信息",
    "金融科技": "电子信息",
    "工业软件": "电子信息",
    "通信设备": "电子信息",
    "通信服务": "电子信息",
    "卫星互联网": "电子信息",
    "运营商": "电子信息",
    # —— 医药 ——
    "化学制药": "生物制药",
    "中药": "生物制药",
    "生物制品": "生物制药",
    "创新药": "生物制药",
    "CXO / 医药外包": "生物制药",
    "疫苗": "生物制药",
    "血液制品": "生物制药",
    "医疗器械": "医疗器械",
    "医疗服务": "生物制药",
    "医药商业": "商业百货",
    # —— 新能源 / 电力设备 ——
    "电池": "电器行业",
    "光伏设备": "电器行业",
    "风电设备": "电器行业",
    "储能": "电器行业",
    "电网设备": "发电设备",
    "电机": "电器行业",
    "氢能源": "化工行业",
    "其他电源设备": "电器行业",
    # —— 汽车 ——
    "乘用车": "汽车制造",
    "商用车": "汽车制造",
    "汽车零部件": "汽车制造",
    "汽车整车": "汽车制造",
    "汽车服务": "汽车制造",
    "智能驾驶": "汽车制造",
    "新能源车": "汽车制造",
    # —— 机械 / 军工 ——
    "通用设备": "机械行业",
    "专用设备": "机械行业",
    "仪器仪表": "仪器仪表",
    "工程机械": "机械行业",
    "自动化设备": "机械行业",
    "机器人": "机械行业",
    "轨交设备": "机械行业",
    "船舶制造": "船舶制造",
    "航天装备": "飞机制造",
    "航空装备": "飞机制造",
    "军工电子": "电子信息",
    "地面兵装": "机械行业",
    "商业航天": "飞机制造",
    # —— 有色 / 化工 ——
    "工业金属": "有色金属",
    "贵金属 / 黄金": "有色金属",
    "能源金属 / 锂": "有色金属",
    "小金属": "有色金属",
    "金属新材料": "有色金属",
    "稀土": "有色金属",
    "化学原料": "化工行业",
    "化学制品": "化工行业",
    "化学纤维": "化纤行业",
    "塑料": "塑料制品",
    "橡胶": "化工行业",
    "农化制品": "农药化肥",
    "非金属材料": "化工行业",
    # —— 消费 ——
    "白酒": "酿酒行业",
    "食品加工": "食品行业",
    "饮料乳品": "食品行业",
    "休闲食品": "食品行业",
    "调味发酵品": "食品行业",
    "啤酒": "酿酒行业",
    "种植业": "农林牧渔",
    "养殖业": "农林牧渔",
    "农产品加工": "农林牧渔",
    "渔业": "农林牧渔",
    "饲料": "农林牧渔",
    "动物保健": "农林牧渔",
    "白色家电": "家电行业",
    "黑色家电": "家电行业",
    "小家电": "家电行业",
    "厨卫电器": "家电行业",
    "家电零部件": "家电行业",
    "纺织制造": "纺织行业",
    "服装家纺": "服装鞋类",
    "饰品": "商业百货",
    "造纸": "造纸行业",
    "包装印刷": "印刷包装",
    "家居用品": "家具行业",
    "文娱用品": "其它行业",
    # —— 商贸 / 服务 / 传媒 ——
    "一般零售": "商业百货",
    "专业连锁": "商业百货",
    "互联网电商": "商业百货",
    "贸易": "物资外贸",
    "酒店餐饮": "酒店旅游",
    "旅游及景区": "酒店旅游",
    "教育": "传媒娱乐",
    "专业服务": "其它行业",
    "游戏": "传媒娱乐",
    "影视院线": "传媒娱乐",
    "广告营销": "传媒娱乐",
    "出版": "传媒娱乐",
    "数字媒体": "传媒娱乐",
    # —— 金融 / 地产 / 建筑 ——
    "国有大行": "金融行业",
    "股份制银行": "金融行业",
    "城商行": "金融行业",
    "农商行": "金融行业",
    "证券": "金融行业",
    "保险": "金融行业",
    "多元金融": "金融行业",
    "房地产开发": "房地产",
    "房地产服务": "房地产",
    "房屋建设": "建筑建材",
    "基础建设": "建筑建材",
    "专业工程": "建筑建材",
    "装修装饰": "建筑建材",
    "工程咨询服务": "建筑建材",
    "水泥": "水泥行业",
    "玻璃玻纤": "玻璃行业",
    "装修建材": "建筑建材",
    # —— 周期 / 公用 ——
    "普钢": "钢铁行业",
    "特钢": "钢铁行业",
    "冶钢原料": "钢铁行业",
    "动力煤": "煤炭行业",
    "焦煤": "煤炭行业",
    "焦炭": "煤炭行业",
    "油气开采": "石油行业",
    "油服工程": "石油行业",
    "炼化及贸易": "石油行业",
    "电力": "电力行业",
    "燃气": "供水供气",
    "水务": "供水供气",
    "航运港口": "交通运输",
    "物流": "交通运输",
    "铁路公路": "公路桥梁",
    "航空机场": "交通运输",
    "环境治理": "环保行业",
    "环保设备": "环保行业",
    "固废处理": "环保行业",
    "化妆品": "化工行业",
    "医疗美容": "医疗器械",
    "个护用品": "化工行业",
    # —— 一级行业名（板块树顶层选中时用，2026-10-07 补齐）——
    "国防军工": "飞机制造",
    "银行": "金融行业",
    "非银金融": "金融行业",
    "钢铁": "钢铁行业",
    "煤炭": "煤炭行业",
    "电力设备": "电器行业",
    "医药生物": "生物制药",
    "电子": "电子器件",
    "计算机": "电子信息",
    "通信": "电子信息",
    "汽车": "汽车制造",
    "机械设备": "机械行业",
    "基础化工": "化工行业",
    "食品饮料": "食品行业",
    "农林牧渔": "农林牧渔",
    "家用电器": "家电行业",
    "纺织服饰": "纺织行业",
    "轻工制造": "造纸行业",
    "商贸零售": "商业百货",
    "社会服务": "酒店旅游",
    "传媒": "传媒娱乐",
    "房地产": "房地产",
    "建筑装饰": "建筑建材",
    "建筑材料": "水泥行业",
    "石油石化": "石油行业",
    "公用事业": "电力行业",
    "交通运输": "交通运输",
    "环保": "环保行业",
    "美容护理": "化工行业",
    "有色金属": "有色金属",
}


def _sina_sector_map() -> dict:
    """新浪行业板块：名称 → 节点代码（如 玻璃行业 → new_blhy）。
    2026-10-07 新增：东财板块接口整体限流时的备用源。"""
    m = {}
    try:
        raw = http_get(
            "https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php",
            decode="gbk",
            headers={"Referer": "https://finance.sina.com.cn"},
        )
        mm = re.search(r"=\s*(\{.*\})", raw)
        if mm:
            d = json.loads(mm.group(1))
            for v in d.values():
                parts = v.split(",")
                if len(parts) >= 2 and parts[0] and parts[1]:
                    m[parts[1].strip()] = parts[0].strip()
    except Exception:
        pass
    return m


def _sina_sector_members(node: str, force: bool = False) -> list:
    """新浪行业成分股（备用源）。返回与东财成分相同结构。"""
    out = []
    try:
        for page in range(1, 6):
            url = (
                "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                "Market_Center.getHQNodeData?page=%d&num=100&sort=symbol&asc=1"
                "&node=%s&symbol=&_s_r_a=page" % (page, node)
            )
            raw = http_get(
                url, force=force, headers={"Referer": "https://finance.sina.com.cn"}
            )
            arr = json.loads(raw)
            if not isinstance(arr, list) or not arr:
                break
            for it in arr:
                code = str(it.get("code") or "")[-6:]
                if not code:
                    continue
                out.append(
                    {
                        "code": code,
                        "name": it.get("name") or "",
                        "last": _num(it.get("trade")),
                        "pct": _num(it.get("changepercent")),
                        "turnover": _num(it.get("turnoverratio")),
                        "vol_ratio": None,
                        "main_inflow": None,
                        "main_inflow_pct": None,
                        "industry": "",
                        "mktcap_bn": _mktcap_bn(it.get("mktcap")),
                        "pb": _pb_v(it.get("pb")),
                        "source": "sina",
                    }
                )
            if len(arr) < 100:
                break
    except Exception:
        return out
    return out


def _fetch_members_via_sina(sector_names: list, force: bool = False):
    """板块成分备用通道：新浪行业名模糊匹配 → 拉成分。
    2026-10-07 新增，解决东财板块接口限流导致候选池为空的问题。"""
    smap = _sina_sector_map()
    if not smap:
        return {"sectors": [], "members": []}

    used = []
    merged: dict = {}
    for name in sector_names or []:
        nm = str(name).strip()
        if not nm:
            continue
        # ① 同花顺细分名 → 新浪粗行业别名（2026-10-07 新增，解决口径不一致）
        alias = SINA_SECTOR_ALIAS.get(nm)
        node = smap.get(alias) if alias else None
        matched_name = alias or nm
        # ② 精确匹配
        if not node:
            node = smap.get(nm)
            matched_name = nm
        # ③ 包含匹配
        if not node:
            for k, v in smap.items():
                if nm in k or k in nm:
                    node = v
                    matched_name = k
                    break
        if not node or any(s.get("code") == node for s in used):
            continue
        used.append({"code": node, "name": matched_name})
        for m in _sina_sector_members(node, force=force):
            row = merged.setdefault(m["code"], dict(m))
            sel = list(row.get("selected_sectors") or [])
            if nm not in sel:
                sel.append(nm)
            row["selected_sectors"] = sel
    return {"sectors": used, "members": list(merged.values())}


def fetch_sector_members_by_names(sector_names: list, force: bool = False):
    """同花顺行业精确范围；分页不全时整个范围停止，不能把首屏当全量。"""
    catalog = fetch_ths_industries(force)
    by_name = {n["name"]: n for n in catalog.get("nodes", [])}
    unknown = [n for n in sector_names if n not in by_name]
    if unknown:
        return {
            "sectors": [],
            "members": [],
            "data_insufficient": True,
            "reason": "同花顺行业目录无法验证所选范围：" + "、".join(unknown),
        }
    sector_names = list(dict.fromkeys(sector_names))
    constituents = {}
    sectors = []
    membership = []
    missing = []
    nodes = [by_name[name] for name in sector_names]
    # One SDK process for all cache misses; never pass a TDX code to THS.
    tdx_members = {}
    uncached = [n["name"] for n in nodes if not _fresh_members_cache(n)]
    if uncached:
        try:
            from tdx_provider import TDX

            tdx_members = TDX.fetch("industry_members", {"names": uncached})
        except Exception:
            pass

    def resolve(node):
        return _resolve_members_cached(node, force, tdx_members.get(node["name"]))

    with ThreadPoolExecutor(max_workers=6) as executor:
        resolved = list(executor.map(resolve, nodes))
    for node, (rows, meta) in zip(nodes, resolved):
        name = node["name"]
        sectors.append(node)
        membership.append(meta)
        if not rows:
            missing.append(name)
        for code, stock_name in rows.items():
            row = constituents.setdefault(
                code,
                {
                    "code": code,
                    "name": stock_name,
                    "selected_sectors": [],
                    "membership_sources": [],
                },
            )
            row["selected_sectors"].append(name)
            row["membership_sources"].append(meta)
    quotes = {}
    codes = list(constituents)
    if codes:
        try:
            quotes = _DATASOURCE_ROUTER.get(
                "quotes",
                {
                    "codes": codes,
                    "names": {c: r["name"] for c, r in constituents.items()},
                    "force": force,
                },
            )
        except Exception:
            pass

    def pull(row):
        quote = quotes.get(row["code"])
        if not quote:
            try:
                quote = fetch_quote(row["code"], force, allow_tdx=True)
            except Exception:
                return None
        if not quote:
            return None
        return {
            **row,
            **quote,
            "industry": row["selected_sectors"][0],
            "source": " / ".join(m["source"] for m in row["membership_sources"])
            + " / "
            + str(quote.get("source") or "数据不足"),
            "pct": quote.get("change_pct"),
            "main_inflow": None,
            "main_inflow_pct": None,
        }

    with ThreadPoolExecutor(max_workers=8) as executor:
        rows = list(executor.map(pull, constituents.values()))
    missing_quotes = sum(row is None for row in rows)
    return {
        "sectors": sectors,
        "members": [r for r in rows if r],
        "membership": membership,
        "missing_sectors": missing,
        "quote_missing": missing_quotes,
        "src": "行业成分实际来源见membership",
        "data_insufficient": not any(rows),
        "reason": "所选行业未取得有效报价" if not any(rows) else None,
    }


_THS_CATALOG = None

# 2026-10-08：行业目录和行业成分变化很慢，落盘缓存一天（/app/data 是持久卷，重启不丢）。
# 原先每次点击都带 fresh 重新逐页抓同花顺，几十个行业要翻上百页：既会超过 nginx 的 180 秒，
# 也让出口 IP 被同花顺封禁（403 Nginx forbidden）。抓取失败时用上次成功的缓存兜底。
INDUSTRY_CACHE_DIR = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "data", "industry_cache"
)
INDUSTRY_CACHE_TTL = 24 * 3600


def _industry_cache_path(key):
    return os.path.join(INDUSTRY_CACHE_DIR, key + ".json")


def _industry_cache_load(key):
    try:
        with open(_industry_cache_path(key), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _industry_cache_save(key, value):
    try:
        os.makedirs(INDUSTRY_CACHE_DIR, exist_ok=True)
        tmp = _industry_cache_path(key) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"saved_at": time.time(), "value": value}, f, ensure_ascii=False)
        os.replace(tmp, _industry_cache_path(key))
    except Exception:
        pass


def _cache_time_text(ts):
    return time.strftime("%m-%d %H:%M", time.gmtime(ts + 8 * 3600))


def _fresh_members_cache(node):
    disk = _industry_cache_load("members_v2_" + node["code"])
    return (
        disk if disk and time.time() - disk["saved_at"] < INDUSTRY_CACHE_TTL else None
    )


def _resolve_members_cached(node, force=False, tdx=None):
    """行业成分：一天内直接用缓存（忽略 fresh）；实时抓取失败时退回上次的缓存。
    大行业匿名只能翻到前几页（部分成分）也照样缓存，但不覆盖已有的完整缓存。"""
    from industry_sources import resolve_members

    key = "members_v2_" + node["code"]
    disk = _industry_cache_load(key)
    if disk and time.time() - disk["saved_at"] < INDUSTRY_CACHE_TTL:
        rows, meta = disk["value"]
        return rows, dict(meta, cached_at=disk["saved_at"])
    if tdx and tdx.get("members"):
        rows = tdx["members"]
        meta = {
            "selected_sector": node["name"],
            "checked_at": time.time(),
            "source_time": None,
            "source": "通达信同名行业成分（近似同花顺）",
            "mapped_code": tdx["code"],
            "approximate": True,
            "complete": True,
            "coverage_note": "按同名行业取通达信实际成分，分类口径可能与同花顺有差异",
        }
    else:
        rows, meta = resolve_members(
            node, http_get, _sina_sector_map, _sina_sector_members, force
        )
    if rows and (
        meta.get("complete") or not (disk and disk["value"][1].get("complete"))
    ):
        _industry_cache_save(key, [rows, meta])
        return rows, meta
    if disk:
        cached_rows, cached_meta = disk["value"]
        reasons = (meta.get("fallback_reasons") or []) + [
            "实时成分不可用，使用 " + _cache_time_text(disk["saved_at"]) + " 的缓存"
        ]
        return cached_rows, dict(
            cached_meta,
            stale=True,
            cached_at=disk["saved_at"],
            fallback_reasons=reasons,
        )
    return rows, meta


_TDX_TREE_PROVIDER = None


def fetch_ths_industries(force=False):
    global _THS_CATALOG
    if _THS_CATALOG and time.time() - _THS_CATALOG[1] < INDUSTRY_CACHE_TTL:
        return _THS_CATALOG[0]
    disk = _industry_cache_load("ths_catalog")

    # Only THS identifiers belong in this catalog. Old TDX caches are quarantined by validation.
    def valid(value):
        nodes = value.get("nodes", [])
        return (
            bool(nodes)
            and value.get("source") == "https://q.10jqka.com.cn/thshy/"
            and all(re.fullmatch(r"\d{6}", n.get("code", "")) for n in nodes)
        )

    if disk and not valid(disk["value"]):
        disk = None
    if not disk:
        try:
            seed = os.path.join(
                os.path.dirname(__file__),
                "..",
                "deploy",
                "seed",
                "industry_cache",
                "ths_catalog.json",
            )
            with open(seed, encoding="utf-8") as f:
                disk = json.load(f)
            if not valid(disk["value"]):
                disk = None
        except (OSError, ValueError):
            disk = None
    if disk and time.time() - disk["saved_at"] < INDUSTRY_CACHE_TTL:
        _THS_CATALOG = (disk["value"], disk["saved_at"])
        return disk["value"]
    try:
        raw = http_get("https://q.10jqka.com.cn/thshy/", force=force, decode="gbk")
        pairs = re.findall(
            r"href=[\"\'][^\"\']*/thshy/detail/code/(\d+)/[^>]*>([^<]+)</a>", raw
        )
        nodes = [
            {"code": code, "name": name.strip()} for code, name in dict(pairs).items()
        ]
        if not nodes:
            raise ValueError("同花顺行业目录被拒绝或数据不全")
        out = {
            "nodes": nodes,
            "source": "https://q.10jqka.com.cn/thshy/",
            "source_time": None,
            "checked_at": time.time(),
            "data_insufficient": False,
        }
        _THS_CATALOG = (out, time.time())
        _industry_cache_save("ths_catalog", out)
        return out
    except Exception as e:
        if disk:
            out = dict(
                disk["value"],
                stale=True,
                reason="同花顺行业目录暂不可用（"
                + str(e)
                + "），使用 "
                + _cache_time_text(disk["saved_at"])
                + " 的缓存",
            )
            # 10 分钟后再尝试实时抓取，避免封禁期间每次请求都去撞同花顺
            _THS_CATALOG = (out, time.time() - INDUSTRY_CACHE_TTL + 600)
            return out
        return {
            "nodes": [],
            "source": "https://q.10jqka.com.cn/thshy/",
            "source_time": None,
            "checked_at": time.time(),
            "data_insufficient": True,
            "reason": str(e),
        }


def fetch_sector_members(board_code: str, force: bool = False):
    try:
        members = {}
        for page in range(1, 9):
            raw = http_get(
                "http://push2delay.eastmoney.com/api/qt/clist/get?fid=f12&po=1&pz=100&pn=%d&np=1&fltt=2&fs=b:%s&fields=f12,f14,f100"
                % (page, board_code),
                force=force,
            )
            data = json.loads(raw).get("data") or {}
            diff = data.get("diff") or []
            if isinstance(diff, dict):
                diff = list(diff.values())
            for row in diff:
                code = str(row.get("f12") or "")
                if re.fullmatch(r"\d{6}", code):
                    members[code] = row
            if len(diff) < 100:
                break
        else:
            return [{"error": "行业成分页数超限，无法验证完整范围"}]
        if not members:
            return []
        quotes = _DATASOURCE_ROUTER.get(
            "quotes",
            {
                "codes": list(members),
                "names": {c: r.get("f14") for c, r in members.items()},
                "force": force,
            },
        )
        return [
            {
                **q,
                "pct": q["change_pct"],
                "industry": members[c].get("f100") or "",
                "main_inflow": None,
                "main_inflow_pct": None,
                "pb": None,
            }
            for c, q in quotes.items()
            if q["change_pct"] < _limit_pct(c, q.get("name", ""))
        ]
    except Exception:
        return [{"error": "行业成分或通达信报价数据不足"}]


# ---------------- 个股多源聚合 + 完整性门禁（2026-08-24 用户要求：K线/信息缺失时必须换源补抓，不能在大部分信息缺失下分析） ----------------
_STOCK_SEARCH_CACHE: dict = {}
_STOCK_SEARCH_TTL = 3600  # 名称/代码解析缓存 1 小时（股票代码不会频繁变动）


def _search_hint_url(kw: str) -> str:
    """腾讯搜索联想接口（支持股票名称/拼音/代码前缀）"""
    return "https://smartbox.gtimg.cn/s3/?q=%s&t=all" % urllib.parse.quote(kw)


def search_stock(keyword: str, force: bool = False) -> dict:
    """名称→代码解析（腾讯 smartbox，同时支持代码、名称、拼音首字母）。
    返回 {query, matched:[{code,name,market}], error?}，最多返回前 8 个候选。"""
    kw = (keyword or "").strip()
    if not kw:
        return {"query": keyword, "matched": [], "error": "空关键词"}
    cached = _STOCK_SEARCH_CACHE.get(kw)
    if cached and not force and (time.time() - cached[0] < _STOCK_SEARCH_TTL):
        return cached[1]
    # 纯 6 位数字：直接按规则构造市场前缀，无需搜索
    if kw.isdigit() and len(kw) == 6:
        mkt = (
            "bj"
            if kw.startswith(("4", "8"))
            else ("sh" if kw.startswith(("6", "9", "5")) else "sz")
        )
        q = fetch_quote(kw, force=True)
        if q and q.get("name"):
            out = {
                "query": kw,
                "matched": [{"code": kw, "name": q["name"], "market": mkt}],
            }
            _STOCK_SEARCH_CACHE[kw] = (time.time(), out)
            return out
    try:
        raw = http_get(_search_hint_url(kw), decode="gbk", force=force, timeout=6.0)
        # 返回格式 v_hint="sh~600519~贵州茅台~贵州茅台~GP-A~1~~0~..."
        matched = []
        for m in re.finditer(r'v_hint="([^"]*)"', raw):
            parts = m.group(1).split("~")
            if len(parts) < 3:
                continue
            mkt, code, name = parts[0], parts[1], parts[2]
            if not (mkt in ("sh", "sz", "bj") and code.isdigit() and len(code) == 6):
                continue
            # 腾讯 smartbox 返回 \uXXXX 字面量，需手动反转义为真实中文名
            if "\\u" in name:
                try:
                    name = name.encode("utf-8").decode("unicode_escape")
                except Exception:
                    pass
            matched.append({"code": code, "name": name, "market": mkt})
        # 去重（同代码只留一条）
        seen, uniq = set(), []
        for s in matched:
            if s["code"] in seen:
                continue
            seen.add(s["code"])
            uniq.append(s)
        out = {"query": kw, "matched": uniq[:8]}
        if not uniq:
            # 兜底：尝试东财行情接口直接匹配名称
            try:
                url = (
                    "http://push2delay.eastmoney.com/api/qt/clist/get?pn=1&pz=8&po=1&np=1"
                    "&fltt=2&invt=2&fid=f3&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f12,f13,f14"
                )
                raw2 = http_get(url, force=force)
                d = json.loads(raw2)
                (d.get("data") or {}).get("diff") or []
                # 东财接口不能按名称过滤，仅作为最终兜底直接返回空（避免无效全量扫描）
            except Exception:
                pass
        _STOCK_SEARCH_CACHE[kw] = (time.time(), out)
        return out
    except Exception as e:
        return {"query": kw, "matched": [], "error": str(e)}


def fetch_single_stock(symbol: str, force: bool = False) -> dict:
    symbol = (symbol or "").strip()
    if not re.fullmatch(r"\d{6}", symbol):
        return {"symbol": symbol, "error": "无效股票代码，需 6 位数字"}
    quote = fetch_quote(symbol, force)
    kline = fetch_kline_analysis(symbol, force)
    tail = fetch_tail(symbol)
    out = {"symbol": symbol, "sources": {}}
    for key, value in [("quote", quote), ("kline", kline), ("tail", tail)]:
        if value and not value.get("error"):
            out[key] = value
            out["sources"][key] = "通达信"
    missing = [
        label
        for key, label in [
            ("quote", "实时行情"),
            ("kline", "日K技术面"),
            ("tail", "尾盘分时"),
        ]
        if key not in out
    ]
    if missing:
        return {
            **out,
            "missing": missing,
            "error": "通达信信息不足，拒绝分析：缺失 " + "/".join(missing),
        }
    try:
        out["news"] = fetch_news_search(
            quote.get("name") or symbol, force=force, limit=20, days=7
        )
        out["sources"]["news"] = "eastmoney_7x24"
    except Exception:
        out["news"] = {"error": "消息面抓取失败", "total": 0, "items": []}
    if out["news"].get("error"):
        out["warning"] = "消息面抓取失败，本次仅基于技术面分析"
    out["complete"] = True
    return out


def _today_str() -> str:
    import datetime

    return datetime.datetime.now(
        datetime.timezone(datetime.timedelta(hours=8))
    ).strftime("%Y-%m-%d")


# ---------------- 个股日K（通达信，用于均线/量能） ----------------
def fetch_kline_raw(code: str, days: int = 30, force: bool = False):
    try:
        return _DATASOURCE_ROUTER.get(
            "daily", {"code": code, "days": days, "adjust": "front", "force": force}
        )
    except Exception:
        return []


# 技术面结果缓存（2026-08-25）：日K在非交易时段不更新，同一进程内复用已算好的技术面，
# 避免并发拉取/换源导致同一只票技术面抖动（曾导致 shortlist 进出、前5名漂移）。
_TECH_CACHE = LastGoodCache()


def _batch_daily(codes, force=False):
    try:
        from tdx_provider import TDX

        return TDX.daily_batch(codes, force)
    except Exception:
        return {code: [] for code in codes}


def fetch_kline_analysis(symbol: str, force: bool = False, bars: list | None = None):
    # 技术信号阈值读取持久化规则配置，支持自动复盘后的参数调整。
    _rule_cfg = load_rules_config()
    _rule_t = _rule_cfg.get("thresholds") or DEFAULT_RULES_CONFIG["thresholds"]
    """个股完整技术面摘要：均线 / MACD / KDJ / 量比 / 换手 / 支撑压力 / 筹码集中度 / 超跌反弹信号。
    数据来自通达信前复权日K（60根），纯指标计算，无主观判断。
    2026-08-25：结果带进程内缓存（force 也复用，日K不更新则结果不变）。"""
    if not force and _TECH_CACHE.get(symbol):
        return _TECH_CACHE.get(symbol)
    k = bars if bars is not None else fetch_kline_raw(symbol, 60, force=force)
    if len(k) < 30:
        _TECH_CACHE[symbol] = {"symbol": symbol, "error": "K线不足"}
        return _TECH_CACHE[symbol]
    closes = [x["close"] for x in k]
    highs = [x["high"] for x in k]
    lows = [x["low"] for x in k]
    vols = [x["volume"] for x in k]
    n = len(closes)
    last = closes[-1]

    # ---- 均线 ----
    ma5 = sum(closes[-5:]) / 5
    ma10 = sum(closes[-10:]) / 10
    ma20 = sum(closes[-20:]) / 20
    ma60 = sum(closes[-60:]) / 60 if n >= 60 else sum(closes) / n

    # ---- MACD (12,26,9) ----
    def ema(arr, period):
        if not arr:
            return []
        e = arr[0]
        out = [e]
        for v in arr[1:]:
            e = e + 2 / (period + 1) * (v - e)
            out.append(e)
        return out

    ema12 = ema(closes, 12)
    ema26 = ema(closes, 26)
    dif = [a - b for a, b in zip(ema12, ema26)]
    dea = ema(dif, 9)
    macd_hist = [(d - s) * 2 for d, s in zip(dif, dea)]
    dif_now, dea_now, hist_now = dif[-1], dea[-1], macd_hist[-1]
    macd_gold_cross = dif[-2] <= dea[-2] and dif[-1] > dea[-1]  # 今日金叉
    macd_above_zero = dif_now > 0 and dea_now > 0  # 零轴上方
    macd_hist_turn = macd_hist[-1] > macd_hist[-2]  # 红柱放大

    # ---- KDJ (9,3,3) ----
    kdj_k, kdj_d = 50.0, 50.0
    for i in range(max(0, n - 9), n):
        hh = max(highs[max(0, i - 8) : i + 1])
        ll = min(lows[max(0, i - 8) : i + 1])
        rsv = (closes[i] - ll) / (hh - ll) * 100 if hh > ll else 50
        kdj_k = 2 / 3 * kdj_k + 1 / 3 * rsv
        kdj_d = 2 / 3 * kdj_d + 1 / 3 * kdj_k
    kdj_j = 3 * kdj_k - 2 * kdj_d
    kdj_gold_cross = kdj_k > kdj_d and (kdj_k - kdj_d) < 8  # 金叉且刚形成
    kdj_oversold = kdj_k < 20 and kdj_d < 20  # 超卖区

    # ---- 量比 / 换手近似（量比=当日量/5日均量，已有） ----
    vol_ma5 = sum(vols[-6:-1]) / 5 if len(vols) > 6 else sum(vols) / len(vols)
    vol_ratio = vols[-1] / vol_ma5 if vol_ma5 else 0

    # ---- 支撑 / 压力位（近20日高低点 + 均线） ----
    recent_high = max(highs[-20:])
    recent_low = min(lows[-20:])
    support = max(ma20, recent_low * 0.98)  # 支撑≈20日线或近20日低点下方2%
    resistance = (
        min(recent_high, max(ma5, ma10) * 1.02) if last < recent_high else recent_high
    )

    # ---- 筹码集中度近似（成本分布：用近60日量加权均价 ± 标准差） ----
    # 近似算法：筹码密集区≈成交密集价格带；集中度 = 1 - (价差 / 均价)
    wsum = sum(v * c for v, c in zip(vols, closes))
    vsum = sum(vols)
    vwap60 = wsum / vsum if vsum else last  # 60日量加权均价（主力成本）
    price_std = (
        (sum(v * (c - vwap60) ** 2 for v, c in zip(vols, closes)) / vsum) ** 0.5
        if vsum
        else 0
    )
    chip_conc = max(0, 1 - price_std / vwap60) if vwap60 else 0  # 集中度 0~1
    chip_band_low = vwap60 - price_std  # 筹码下沿
    chip_band_high = vwap60 + price_std  # 筹码上沿
    above_chip_band = last > chip_band_high  # 股价突破筹码密集区上沿

    # ---- 超跌反弹信号 ----
    # RSI(14) 超卖 + 乖离率（BIAS）<-8% + 距60日高点回撤>20%
    gains = [max(0, closes[i] - closes[i - 1]) for i in range(1, n)]
    losses = [max(0, closes[i - 1] - closes[i]) for i in range(1, n)]
    avg_gain = sum(gains[-14:]) / 14 if gains else 0
    avg_loss = sum(losses[-14:]) / 14 if losses else 0
    rsi = 100 - 100 / (1 + avg_gain / avg_loss) if avg_loss > 0 else 100
    bias5 = (last - ma5) / ma5 * 100
    drawdown60 = (max(highs) - last) / max(highs) * 100 if highs else 0
    oversold = rsi < 30 or bias5 < -8 or drawdown60 > 20
    oversold_score = sum([rsi < 30, bias5 < -8, drawdown60 > 20])  # 触发几个超跌信号
    # 连续下跌天数（从最新往回数 close<prev_close 的连续天数，超跌多日判断用）
    consec_down_days = 0
    for i in range(n - 1, 0, -1):
        if closes[i] < closes[i - 1]:
            consec_down_days += 1
        else:
            break

    # 连续上涨与回踩恢复信号（只使用已完成日K，确定性计算）
    daily_pcts = [((closes[i] / closes[i - 1]) - 1) * 100 for i in range(1, n)]
    consec_up_days = 0
    for pct_i in reversed(daily_pcts):
        if pct_i > 0:
            consec_up_days += 1
        else:
            break
    consec_big_up_days = 0
    for pct_i in reversed(daily_pcts):
        if pct_i >= float(_rule_t.get("consec_big_up_pct", 3.0)):
            consec_big_up_days += 1
        else:
            break
    consec_small_up_days = 0
    for pct_i in reversed(daily_pcts):
        if (
            float(_rule_t.get("consec_small_up_min_pct", 0.3))
            <= pct_i
            < float(_rule_t.get("consec_small_up_max_pct", 3.0))
        ):
            consec_small_up_days += 1
        else:
            break
    lookback = int(_rule_t.get("pullback_lookback_days", 5))
    pb_start = max(0, len(closes) - lookback - 1)
    pb_peak = max(closes[pb_start:-1]) if len(closes) - pb_start > 1 else closes[-2]
    pb_low = min(closes[pb_start:]) if len(closes) - pb_start > 0 else closes[-1]
    pullback_pct = (pb_peak - pb_low) / pb_peak * 100 if pb_peak else 0
    last_day_pct = daily_pcts[-1] if daily_pcts else 0
    pullback_recover = bool(
        pullback_pct >= float(_rule_t.get("pullback_min_pct", 1.5))
        and last_day_pct >= float(_rule_t.get("pullback_recover_min_pct", 0.3))
    )

    # ---- 位置 / 累计涨幅 ----
    prev_pct = (
        (closes[-1] / closes[-2] - 1) * 100 if n > 1 else 0
    )  # 昨日涨幅（前日涨得多→次日兑现风险）
    chg3 = (last / closes[-4] - 1) * 100 if n > 4 else 0  # 近3日累计涨幅
    chg5 = (
        (last / closes[-6] - 1) * 100 if n > 6 else 0
    )  # 近5日累计涨幅（超跌多日/涨幅过大判断）
    chg20 = (last / closes[-21] - 1) * 100 if n > 21 else 0
    chg60 = (last / closes[0] - 1) * 100
    low60 = min(x["low"] for x in k)
    high60 = max(x["high"] for x in k)
    pos_in_60 = (last - low60) / (high60 - low60) if high60 > low60 else 0.5

    # ---- 连板数 / 60日新高 / 一字板（2026-08-22 溢价回测实证：连板越高溢价越确定、一字板幅度最大、新高溢价率高） ----
    conn_boards = 0
    for i in range(n - 1, 0, -1):
        # 连续涨停判定：当日涨幅≥9.4%（近似涨停，20cm按19.4）
        thr = 19.4 if symbol.startswith(("688", "300", "301")) else 9.4
        if (closes[i] / closes[i - 1] - 1) * 100 >= thr:
            conn_boards += 1
        else:
            break
    new_high60 = last >= high60 * 0.999  # 60日新高（触及或突破）
    one_word = (
        last >= high60 * 0.999 and (highs[-1] - lows[-1]) / last < 0.03
    )  # 一字/T字板（近60日高位+当日振幅<3%）
    zt20_cnt = 0  # 近20日涨停次数
    for i in range(max(0, n - 20), n):
        thr = 19.4 if symbol.startswith(("688", "300", "301")) else 9.4
        if i > 0 and (closes[i] / closes[i - 1] - 1) * 100 >= thr:
            zt20_cnt += 1
    # 当日振幅（一字板识别补充）
    amp_today = (highs[-1] - lows[-1]) / last * 100 if last else 0

    _result = {
        "symbol": symbol,
        "last": round(last, 2),
        # 均线
        "ma5": round(ma5, 2),
        "ma10": round(ma10, 2),
        "ma20": round(ma20, 2),
        "ma60": round(ma60, 2),
        "bull_align": ma5 > ma10 > ma20,
        "above_ma20": last > ma20,
        # MACD
        "macd_dif": round(dif_now, 3),
        "macd_dea": round(dea_now, 3),
        "macd_hist": round(hist_now, 3),
        "macd_gold_cross": macd_gold_cross,
        "macd_above_zero": macd_above_zero,
        "macd_hist_expand": macd_hist_turn,
        # KDJ
        "kdj_k": round(kdj_k, 1),
        "kdj_d": round(kdj_d, 1),
        "kdj_j": round(kdj_j, 1),
        "kdj_gold_cross": kdj_gold_cross,
        "kdj_oversold": kdj_oversold,
        # 量能
        "vol_ratio": round(vol_ratio, 2),
        "vol_ma5": vol_ma5,
        # 支撑压力
        "support": round(support, 2),
        "resistance": round(resistance, 2),
        "recent_high": round(recent_high, 2),
        "recent_low": round(recent_low, 2),
        # 筹码
        "chip_conc": round(chip_conc, 3),
        "chip_band_low": round(chip_band_low, 2),
        "chip_band_high": round(chip_band_high, 2),
        "above_chip_band": above_chip_band,
        # 超跌 / 位置
        "rsi14": round(rsi, 1),
        "bias5": round(bias5, 1),
        "drawdown_60d": round(drawdown60, 1),
        "oversold": oversold,
        "oversold_signals": oversold_score,
        "consec_down_days": consec_down_days,
        "prev_pct": round(prev_pct, 1),
        "chg_3d": round(chg3, 1),
        "chg_5d": round(chg5, 1),  # 昨日涨幅 / 近5日累计涨幅（兑现与超跌多日）
        "consec_up_days": consec_up_days,
        "consec_big_up_days": consec_big_up_days,
        "last_day_pct": round(last_day_pct, 1),
        "consec_small_up_days": consec_small_up_days,
        "pullback_pct": round(pullback_pct, 1),
        "pullback_recover": pullback_recover,
        "chg_20d": round(chg20, 1),
        "chg_60d": round(chg60, 1),
        "pos_in_60d": round(pos_in_60, 2),
        "low60": round(low60, 2),
        "high60": round(high60, 2),
        # 2026-08-22 溢价回测实证新增：连板/新高/一字板/近20日涨停次数/当日振幅
        "conn_boards": conn_boards,
        "new_high60": new_high60,
        "one_word": one_word,
        "zt20_cnt": zt20_cnt,
        "amp_today": round(amp_today, 2),
    }
    _result.update(
        source=k[-1].get("source") or "通达信日K",
        source_time=k[-1]["date"] + "（日K日期）",
    )
    _TECH_CACHE[symbol] = _result
    return _result


# ---------------- 个股尾盘分时（通达信） ----------------
def fetch_tail(symbol: str):
    data = fetch_intraday(symbol)
    pts = data.get("points") or []
    tail = [p for p in pts if p["t"] >= "1400"]
    if len(pts) < 100 or not tail:
        return {"symbol": symbol, "error": "通达信尾盘分时数据不足"}
    total_vol = sum(p["vol"] for p in pts)
    if total_vol <= 0:
        return {"symbol": symbol, "error": "成交量不足"}
    last5 = [p for p in pts if p["t"] >= "1455"]
    high, low = max(p["price"] for p in pts), min(p["price"] for p in pts)
    return {
        "symbol": symbol,
        "tail_vol_ratio": round(sum(p["vol"] for p in tail) / total_vol, 2),
        "tail_chg": round((tail[-1]["price"] / tail[0]["price"] - 1) * 100, 2),
        "last5_chg": round((last5[-1]["price"] / last5[0]["price"] - 1) * 100, 2)
        if len(last5) >= 2
        else 0,
        "close_pos": round((pts[-1]["price"] - low) / (high - low), 2)
        if high > low
        else 0,
        "source": "通达信",
        "source_time": data.get("source_time"),
    }


def fetch_market_minute(code: str, date: str, force: bool = False):
    try:
        return _DATASOURCE_ROUTER.get(
            "minute", {"code": code, "date": date, "force": force}
        )
    except Exception:
        return []


def _minute_date(raw: str) -> str:
    d = raw.replace("-", "")
    return d[:4] + "-" + d[4:6] + "-" + d[6:8] if len(d) == 8 else ""


def _minute_source_time(date: str, hm: str) -> str:
    d = date.replace("-", "")
    t = hm.replace(":", "")
    return d + t + "00" if len(d) == 8 and len(t) == 4 else ""


def fetch_intraday(code: str, force: bool = False) -> dict:
    q = fetch_quote(code, force)
    empty = {
        "symbol": code,
        "prev_close": None,
        "points": [],
        "count": 0,
        "src": "tdx",
        "date": None,
        "vwap_valid": False,
    }
    if not q:
        return empty
    date = _minute_date(q["time"][:8])
    bars = fetch_market_minute(code, date, force)
    if not bars:
        return empty
    pts = []
    volume = amount = 0
    for b in bars:
        volume += b["volume"]
        amount += b["amount"]
        pts.append(
            {
                "t": b["day"][11:16].replace(":", ""),
                "price": b["close"],
                "avg": round(amount / volume, 2) if volume > 0 else None,
                "vol": b["volume"],
                "amount": b["amount"],
            }
        )
    return {
        "symbol": code,
        "prev_close": q["prev_close"],
        "points": pts,
        "count": len(pts),
        "src": "tdx",
        "date": date,
        "source_time": _minute_source_time(date, pts[-1]["t"]),
        "vwap_valid": volume > 0,
    }


# ---------------- A02/A03：真实交易日窗口（2026-10-07） ----------------
# 复盘窗口必须落在推荐日的【下一个真实交易日】9:30-9:50：周末、法定节假日都要处理，
# 不能只跳周末。交易日历直接读取通达信交易所日历。
def _trading_days(_code_unused: str = "") -> list:
    try:
        return _DATASOURCE_ROUTER.get("calendar", {"start": "20200101"})
    except Exception:
        return []


def _next_trading_day(code: str, rec_date: str) -> str | None:
    """推荐日 rec_date 的下一个真实交易所交易日；周末/节假日自动跳过；无则 None。"""
    days = _trading_days(code)
    for d in days:
        if d > rec_date:
            return d
    return None


def _rec_day_close(code: str, rec_date: str) -> float | None:
    # 未复权日线与历史分钟同源、同口径；不使用其他日期近似。
    try:
        bars = _DATASOURCE_ROUTER.get(
            "daily",
            {"code": code, "start": rec_date, "end": rec_date, "adjust": "none"},
        )
        return next((b["close"] for b in bars if b["date"] == rec_date), None)
    except Exception:
        return None


_WINDOW_CACHE: dict = {}


def fetch_window_for_recommendation(
    code: str, rec_date: str, force: bool = False
) -> dict:
    """A02/A03 核心入口：按推荐日 rec_date 的下一个真实交易日，取 9:30-9:50 窗口表现。

    口径（用户确认，与策略文档 20261007 一致，文档 SHA 不变）：
      · 命中严格 = 窗口最高价较【推荐日最终收盘价】冲高 ≥ window_hit_min_pct（默认1%）
                  且 窗口末（9:50）时点较推荐日收盘 ≥ window_end_floor_pct（默认 -1%）
      · 缺最终收盘 / 缺历史分钟 / 缺 9:50 点 → 返回 data_insufficient=True，绝不补 0、绝不判命中
      · 周末、节假日自动顺延到下一个真实交易日（交易日历来自通达信交易所日历，非周末纯减法）

    缓存键 = f"win:{code}:{rec_date}"（代码+日期，用户确认的键形态）。
    """
    cfg = load_rules_config()
    t = cfg.get("thresholds") or {}
    ws = str(t.get("window_start", "0930"))
    we = str(t.get("window_end", "0950"))
    hit_min = float(t.get("window_hit_min_pct", 1.0))
    end_floor = float(t.get("window_end_floor_pct", -1.0))
    cache_key = f"win:{code}:{rec_date}"
    if not force and cache_key in _WINDOW_CACHE:
        cached = _WINDOW_CACHE[cache_key]
        # 监工纠偏：数据不足的结果只短缓存（2 分钟），可重试；命中/未命中长缓存
        _insufficient_ttl = 120
        if (
            not cached.get("data_insufficient")
            or (time.time() - cached.get("_ts", 0)) < _insufficient_ttl
        ):
            return cached

    base = {
        "symbol": code,
        "rec_date": rec_date,
        "window_start": ws,
        "window_end": we,
        "hit_min_pct": hit_min,
        "end_floor_pct": end_floor,
    }

    # 1) 推荐日本身必须是真实交易日（推荐日为周末/节假日=脏数据，显示数据不足）
    days = _trading_days(code)
    if not days:
        out = {
            **base,
            "data_insufficient": True,
            "reason": "无法获取可信交易日历（交易所日历不可达）",
            "_ts": time.time(),
        }
        _WINDOW_CACHE[cache_key] = out
        return out
    if rec_date not in days:
        out = {
            **base,
            "data_insufficient": True,
            "reason": "推荐日非交易日（或日历缺失），无当日收盘基准",
            "_ts": time.time(),
        }
        _WINDOW_CACHE[cache_key] = out
        return out

    # 2) 下一真实交易日（周末/节假日自动顺延）
    next_day = _next_trading_day(code, rec_date)
    if not next_day:
        out = {
            **base,
            "data_insufficient": True,
            "pending": True,
            "reason": "等待下一交易日窗口形成",
            "_ts": time.time(),
        }
        _WINDOW_CACHE[cache_key] = out
        return out

    from datetime import datetime, timezone, timedelta

    if (
        next_day == _today_str()
        and datetime.now(timezone(timedelta(hours=8))).strftime("%H%M") <= we
    ):
        out = {
            **base,
            "next_trading_day": next_day,
            "data_insufficient": True,
            "pending": True,
            "reason": "等待今日窗口结束",
            "_ts": time.time(),
        }
        _WINDOW_CACHE[cache_key] = out
        return out

    # 3) 推荐日最终收盘价（同口径未复权；缺失=数据不足，不近似、不补 0）
    base_close = _rec_day_close(code, rec_date)
    if not base_close or base_close <= 0:
        out = {
            **base,
            "next_trading_day": next_day,
            "data_insufficient": True,
            "reason": "缺推荐日最终收盘价",
            "_ts": time.time(),
        }
        _WINDOW_CACHE[cache_key] = out
        return out

    # 4) 下一交易日的窗口分钟数据（通达信未复权分钟，与基准同口径）
    w = _window_from_tdx(code, next_day, ws, we, force=force)
    pts = w.get("prices") or []
    highs = w.get("highs") or []
    end_price = w.get("end_price")
    if not pts or not highs or len(pts) != len(highs):
        out = {
            **base,
            "next_trading_day": next_day,
            "base_close": base_close,
            "data_insufficient": True,
            "reason": "缺历史分钟数据",
            "_ts": time.time(),
        }
        _WINDOW_CACHE[cache_key] = out
        return out

    # 5) 窗口末点必须存在（9:50 时点）：必须有 window_end 那一分钟的真实收盘价；
    #    注意：通达信时刻 "09:50" 与配置 "0950" 归一化后匹配（_window_from_tdx 内已处理）。
    if end_price is None or end_price <= 0:
        out = {
            **base,
            "next_trading_day": next_day,
            "base_close": base_close,
            "data_insufficient": True,
            "reason": "缺窗口末（9:50）时点数据",
            "_ts": time.time(),
        }
        _WINDOW_CACHE[cache_key] = out
        return out

    # 6) 命中判定（监工纠偏）：原始精度先判定，显示才 round——
    #    round 后再比较会把 0.995% 误判 >= 1%；窗口最高必须用分钟 high，9:50 末价用分钟 close。
    window_high = max(highs)
    window_high_pct_raw = (window_high / base_close - 1) * 100
    at_end = end_price
    at_end_pct_raw = (at_end / base_close - 1) * 100
    hit = bool(
        window_high >= base_close * (1 + hit_min / 100)
        and at_end >= base_close * (1 + end_floor / 100)
    )

    out = {
        **base,
        "next_trading_day": next_day,
        "base_close": base_close,
        "src": "tdx",
        "source_time": next_day + " " + we[:2] + ":" + we[2:] + ":00+08:00",
        "points": pts,
        "window_high": round(window_high, 2),
        "window_high_pct": round(window_high_pct_raw, 2),
        "window_high_pct_raw": round(window_high_pct_raw, 6),
        "at_end": round(at_end, 2),
        "at_end_pct": round(at_end_pct_raw, 2),
        "at_end_pct_raw": round(at_end_pct_raw, 6),
        "hit": hit,
        "data_insufficient": False,
        "_ts": time.time(),
    }
    _WINDOW_CACHE[cache_key] = out
    return out


def _window_from_tdx(
    code: str, date: str, window_start: str, window_end: str, force: bool = False
):
    """从通达信 1 分钟K线提取指定日期 [window_start, window_end] 窗口数据。

    监工纠偏（追加第1轮）：返回结构改为
      {"prices": [...], "highs": [...], "end_price": float|None}
      · prices = 各分钟收盘价（通达信分钟 09:31 首条即开盘分钟，其 close 即开盘后首个可成交价）
      · highs  = 各分钟最高价（窗口最高必须用分钟 high，不能用 open/close）
      · end_price = 窗口末（window_end）那一分钟的真实 close（即 9:50 末价）
    """
    try:
        bars = fetch_market_minute(code, date, force=force)
        day_bars = [b for b in bars if b["day"][:10] == date]
        if not day_bars:
            return {"prices": [], "highs": [], "end_price": None}
        prices: list = []
        highs: list = []
        end_price = None
        for b in day_bars:
            hm = b["day"][11:16].replace(":", "")
            if window_start <= hm <= window_end:
                prices.append(float(b["close"]))
                highs.append(float(b["high"]))
                if hm == window_end:
                    end_price = float(b["close"])  # 9:50 分钟的真实收盘价
        return {"prices": prices, "highs": highs, "end_price": end_price}
    except Exception:
        return {"prices": [], "highs": [], "end_price": None}


def fetch_minute_window(
    code: str,
    date: str | None = None,
    force: bool = False,
    window_start: str | None = None,
    window_end: str | None = None,
) -> dict:
    # 统一到推荐日契约，禁止没有日期的当日分钟与历史收盘混用。
    if not date:
        return {
            "symbol": code,
            "data_insufficient": True,
            "reason": "必须提供推荐日 date",
        }
    return fetch_window_for_recommendation(code, date, force)


# ---------------- 全量板块分析 + 规则引擎预筛（次日高开五层逻辑） ----------------
# 用户要求：对所选板块内的【所有】股票进行分析，不能只截取涨幅榜前N。
# 方案：板块全成分逐只拉 K 线算完整技术面 → 规则引擎按五层逻辑硬指标评分预筛
#       → 预筛通过者再拉尾盘分时 → 全部喂给 LLM 精挑最多 10 只（前排 1-3 只实买，后排队列供自动复盘）。

# ---------------- 防御板块识别 + 避险一日游风险（2026-08-21 用户补充） ----------------
# 大盘弱（趋势向下/情绪冰点）时资金避险涌入防御板块（银行/石油/煤炭/电力/公用/黄金/白酒等），
# 往往一日游、次日低走。识别：个股所属行业（东财 f100）命中防御行业关键词。
# 处理：任何时候都扣分（软惩罚，候选仍入选但概率降低）；有持续消息催化或真实资金吸筹的个股豁免。
_DEFENSIVE_CACHE: dict = {}


def is_defensive_stock(stock: dict, cfg: dict) -> bool:
    """个股是否属防御板块（东财行业名 f100 关键词命中）。结果缓存，同一 cfg 幂等。"""
    try:
        words = tuple(cfg["thresholds"].get("defensive_sector_words") or [])
    except Exception:
        words = ()
    key = (str(stock.get("hybk") or ""), words)
    if key in _DEFENSIVE_CACHE:
        return _DEFENSIVE_CACHE[key]
    hybk = str(stock.get("hybk") or "")
    hit = any(w and w in hybk for w in words) if words else False
    # 行业名可能为空（板块成分接口异常时 fallback），不误伤
    _DEFENSIVE_CACHE[key] = bool(hit) if hybk else False
    return _DEFENSIVE_CACHE[key]


def is_fundamental_stock(stock: dict, cfg: dict) -> bool:
    """个股是否属业绩支撑板块（半导体/芯片/医药/新能源/军工等真业绩成长）。
    与防御板块互斥（防御优先）：有真实业绩支撑的成长板块超跌=错杀修复机会，次日大概率补涨。"""
    try:
        words = tuple(cfg["thresholds"].get("fundamental_sector_words") or [])
    except Exception:
        words = ()
    hybk = str(stock.get("hybk") or "")
    if not hybk or not words:
        return False
    # 防御板块优先判定，避免同一板块既扣防御又加业绩（白酒/食品/银行等不在业绩白名单）
    if is_defensive_stock(stock, cfg):
        return False
    return any(w and w in hybk for w in words)


def is_tech_stock(stock: dict, cfg: dict) -> bool:
    """个股是否属科技/成长板块（半导体/电子/通信/计算机/新能源/军工等）。
    用于跷跷板效应判断：科技板块在「防御强科技弱」后次日有修复概率。"""
    try:
        words = tuple(cfg["thresholds"].get("tech_sector_words") or [])
    except Exception:
        words = ()
    hybk = str(stock.get("hybk") or "")
    if not hybk or not words:
        return False
    return any(w and w in hybk for w in words)


def defensive_risk_detail(
    stock: dict, tech: dict, cfg: dict, news: list | None = None
) -> dict | None:
    """防御板块避险一日游风险评估。返回 None=无风险；否则 {defensive: True, exempt: bool, hits: [...]}。
    豁免条件（满足其一即豁免，说明该股不是纯避险资金、次日有持续逻辑）：
      1. 当日快讯命中≥defensive_exempt_news 条（有持续消息催化）
      2. 主力净流入≥defensive_exempt_inflow（真实资金吸筹，非避险）
      3. 尾盘温和推升吸筹信号（tail 温和放量推升，主力主动做多）
    """
    if not is_defensive_stock(stock, cfg):
        return None
    d = cfg.get("decision") or {}
    cfg.get("thresholds") or {}
    exempt_news = int(d.get("defensive_exempt_news", 1))
    exempt_inflow = float(d.get("defensive_exempt_inflow", 0.5e8))
    hits: list = []
    # 1) 消息催化：命中快讯 ≥ 阈值 → 有持续发酵，豁免
    news_hits = _match_news_hits(stock, news or [], cfg)
    if news_hits >= exempt_news:
        return {
            "defensive": True,
            "exempt": True,
            "exempt_reason": "消息持续催化",
            "hits": hits,
        }
    # 2) 主力真实吸筹：净流入 ≥ 阈值 → 非避险资金，豁免
    inflow = _num(stock.get("main_inflow"))
    if inflow >= exempt_inflow:
        return {
            "defensive": True,
            "exempt": True,
            "exempt_reason": "主力真实吸筹",
            "hits": hits,
        }
    # 3) 尾盘温和推升吸筹 → 豁免（主力主动做多迹象）
    tail = stock.get("tail") or {}
    if tail and not tail.get("error"):
        try:
            tail_chg = _num(tail.get("tail_chg"))
            last5 = _num(tail.get("last5_chg"))
            tail_vol = _num(tail.get("tail_vol_ratio"))
        except (TypeError, ValueError):
            tail_chg = last5 = tail_vol = 0.0
        if 0.1 < tail_chg < 1.5 and last5 < 2.5 and tail_vol > 0.15:
            return {
                "defensive": True,
                "exempt": True,
                "exempt_reason": "尾盘温和吸筹",
                "hits": hits,
            }
    return {"defensive": True, "exempt": False, "hits": hits}


def _score_stock(member: dict, tech: dict, cfg: dict | None = None):
    """规则引擎评分（对齐五层逻辑硬指标）。返回 (score, reasons, flags)。
    score 高=次日高开概率高；flags 标记风险（高位/放量滞涨/出货嫌疑/超跌）。
    权重/阈值从 cfg 读取（自动复盘后可一键调整），不传则用默认配置。"""
    cfg = cfg or load_rules_config()
    w = cfg["weights"]
    t = cfg["thresholds"]
    score = 0
    reasons: list = []
    flags = {
        "high_pos": False,
        "volume_trap": False,
        "dump": False,
        "oversold": False,
        "realize_risk": False,
        "same_day_surge_risk": False,
        "momentum_realize_risk": False,
        "negative_news_risk": False,
    }
    if not tech or tech.get("error"):
        return -1, [], flags
    pct = _num(member.get("pct"))
    inflow = _num(member.get("main_inflow"))
    inflow_pct = _num(member.get("main_inflow_pct"))
    turnover = _num(member.get("turnover"))
    vol_ratio = _num(member.get("vol_ratio"))
    # ---- 第4层 技术面加分 ----
    if tech.get("bull_align"):
        score += w["bull_align"]
        reasons.append("均线多头")
    if tech.get("above_ma20"):
        score += w["above_ma20"]
        reasons.append("站上20日线")
    if tech.get("macd_gold_cross"):
        score += w["macd_gold_cross"]
        reasons.append("MACD金叉")
    if tech.get("macd_above_zero"):
        score += w["macd_above_zero"]
        reasons.append("MACD零上")
    if tech.get("macd_hist_expand"):
        score += w["macd_hist_expand"]
        reasons.append("红柱放大")
    if tech.get("kdj_gold_cross"):
        score += w["kdj_gold_cross"]
        reasons.append("KDJ金叉")
    if tech.get("kdj_oversold"):
        score += w["kdj_oversold"]
        reasons.append("KDJ超卖")
    if tech.get("chip_conc", 0) >= float(t["chip_conc_threshold"]):
        score += w["chip_conc"]
        reasons.append("筹码集中")
    if tech.get("above_chip_band"):
        score += w["above_chip_band"]
        reasons.append("突破密集区")
    last = tech.get("last", 0)
    support = tech.get("support", 0)
    if last and support and last > support:
        score += w["support_above"]
        reasons.append("支撑上方")
    # ---- 量价 ----
    if float(t["vol_ratio_min"]) <= vol_ratio <= float(t["vol_ratio_max"]):
        score += w["vol_ratio_ok"]
        reasons.append("温和放量")
    if float(t["turnover_min"]) <= turnover <= float(t["turnover_max"]):
        score += w["turnover_ok"]
        reasons.append("换手适中")
    # ---- 第3层 主力资金意图 ----
    if inflow > 0:
        score += w["main_inflow_pos"]
        reasons.append("主力净流入")
    if inflow_pct >= float(t["inflow_pct_strong"]):
        score += w["inflow_pct_strong"]
        reasons.append("资金占比强")
    if inflow < 0 and pct > 3 and vol_ratio > float(t["vol_ratio_max"]):
        score += w["volume_trap_penalty"]
        flags["volume_trap"] = True
        reasons.append("放量滞涨⚠")
    if pct < -3 and vol_ratio > 2 and inflow < 0:
        flags["dump"] = True
        reasons.append("放量下跌⚠")
    # ---- 高位 / 超跌 ----
    pos = float(tech.get("pos_in_60d", 0.5))
    rsi = float(tech.get("rsi14", 50))
    if pos > float(t["high_pos_hard"]):
        score += w["high_pos_hard_penalty"]
        flags["high_pos"] = True
        reasons.append("高位⚠")
    elif pos > float(t["high_pos_soft"]):
        score += w["high_pos_soft_penalty"]
        reasons.append("偏高")
    # 超买（RSI>80）警惕诱多/冲高回落，次日高开兑现概率低
    if rsi > float(t["rsi_overbought_severe"]):
        score += w["rsi_severe_penalty"]
        reasons.append("严重超买⚠")
    elif rsi > float(t["rsi_overbought_high"]):
        score += w["rsi_high_penalty"]
        reasons.append("超买⚠")
    elif rsi > float(t["rsi_overbought"]):
        score += w["rsi_over_penalty"]
        reasons.append("超买")
    if tech.get("oversold"):
        score += w["oversold_bonus"]
        flags["oversold"] = True
        reasons.append("超跌")
    # ---- 超跌多日反弹（2026-08-21 用户补充）----
    # 超跌多日的股票有反弹趋势：近5日累计跌幅超过阈值 + 连续下跌天数≥阈值 → 低位吸筹次日可能拉起
    chg5 = float(tech.get("chg_5d", 0))
    prev_pct = float(tech.get("prev_pct", 0))
    consec_down = int(tech.get("consec_down_days", 0))
    if (
        tech.get("oversold")
        and chg5 <= -float(t.get("oversold_multi_min", 4.0))
        and consec_down >= int(t.get("oversold_consec_days", 2))
    ):
        score += w["oversold_multi_bonus"]
        reasons.append("超跌多日")
    if tech.get("consec_small_up_days", 0) >= int(
        t.get("consec_small_up_days", 2)
    ) and chg5 <= float(t.get("consec_small_up_chg5_max", 8.0)):
        score += w.get("consecutive_small_up_bonus", 1)
        reasons.append("连续小涨·温和启动")
    if (
        tech.get("pullback_recover")
        and tech.get("bull_align")
        and tech.get("above_ma20")
    ):
        score += w.get("pullback_recover_bonus", 2)
        reasons.append("上升趋势回踩后转强")
    if tech.get("consec_big_up_days", 0) >= int(
        t.get("consec_big_up_days", 2)
    ) and chg5 >= float(t.get("consec_big_up_chg5", 8.0)):
        flags["chase_risk"] = True
        reasons.append("连续大涨追高风险⚠")
    if pct > float(t.get("same_day_surge_pct", 6.0)):
        flags["same_day_surge_risk"] = True
        reasons.append("当日大涨兑现风险⚠")
    # ---- 前日大涨次日兑现风险（2026-08-21 用户补充，软惩罚：仅标记，概率级在 compute_base_gap_prob 扣分）----
    # 前日相对涨得多→次日容易下跌；特别是大涨板块在行情不好时第二天容易兑现。
    # 候选仍可入选（不硬剔除），但标记 realize_risk 供概率扣分与 LLM 解读提示。
    if prev_pct >= float(t.get("prev_pct_hot", 7.0)) and chg5 >= float(
        t.get("chg5_hot", 12.0)
    ):
        flags["realize_risk"] = True
        reasons.append("前日大涨兑现⚠")
    return score, reasons, flags


# ---------------- 三层条件概率模型：市场环境评分（第一层） ----------------
# 2026-09-11 重构：自上而下三层条件概率 P(冲高) = P(大盘可交易) * P(板块有表现|大盘) * P(个股冲高|板块)
# 2026-09-16 v75：市场分层不再决定推荐家数（用户要求“无论行情如何最少推荐三支”）。
# 分层仍决定【仓位建议 position_ratio】与风险提示强度：弱市≤20%、震荡30-50%、强势60-80%。
# max_picks 仅作为该分层的参考家数供展示，实际生效家数区间由 decision.min_picks~decision.top_n 控制。


def compute_market_env_score(
    market_temp: dict, market_vol_ratio: float, market_above_ma20: bool, cfg: dict
) -> dict:
    """策略四项40/30/20/10；缺项无总分，不用其他情报在权重外补分。"""
    idxs = market_temp.get("indexes") or []
    components = {
        "trend": None,
        "sentiment": None,
        "volume": None,
        "profit_effect": None,
    }
    if idxs and all(
        all(i.get(k) is not None for k in ("last", "ma5", "above_ma20", "bull_align"))
        for i in idxs
    ):
        index_weights = {
            "科创综指": 2.0,
            "科创50": 1.5,
            "创业板指": 1.2,
            "深证成指": 1.0,
            "上证指数": 0.5,
        }
        components["trend"] = round(
            sum(
                (
                    15 * (i["last"] > i["ma5"])
                    + 15 * bool(i["above_ma20"])
                    + 10 * bool(i["bull_align"])
                )
                * index_weights.get(i.get("name"), 1)
                for i in idxs
            )
            / sum(index_weights.get(i.get("name"), 1) for i in idxs),
            2,
        )
    n, boards, br = (
        market_temp.get(k) for k in ("limit_up_count", "max_boards", "break_rate")
    )
    if all(v is not None for v in (n, boards, br)):
        components["sentiment"] = (
            (15 if n > 60 else 8 if n >= 30 else 0)
            + (10 if boards >= 4 else 5 if boards >= 2 else 0)
            + (5 if br < 0.15 else 0)
        )
    if market_vol_ratio is not None and market_vol_ratio > 0:
        components["volume"] = (
            20 if market_vol_ratio >= 1.1 else 10 if market_vol_ratio >= 0.85 else 5
        )
    profit = market_temp.get("profit_effect")
    if profit is not None:
        components["profit_effect"] = 10 if profit > 3 else 5 if profit > 0 else 0
    valid = sum(v is not None for v in components.values())
    weights = {"trend": 40, "sentiment": 30, "volume": 20, "profit_effect": 10}
    available_weight = sum(weights[k] for k, v in components.items() if v is not None)
    score = (
        round(
            sum(v for v in components.values() if v is not None)
            / available_weight
            * 100,
            2,
        )
        if available_weight
        else None
    )
    level = (
        "unknown"
        if score is None
        else "strong"
        if score >= 70
        else "neutral"
        if score >= 40
        else "weak"
    )
    return {
        "score": score,
        "level": level,
        "components": components,
        "weights": {"trend": 40, "sentiment": 30, "volume": 20, "profit_effect": 10},
        "valid_components": valid,
        "data_insufficient": not valid,
        "partial": valid < 4,
        "available_weight": available_weight,
        "normalization_note": f"基于 {valid}/4 分项，按已有权重归一"
        if valid < 4
        else "完整4/4分项",
        "max_picks": 5,
        "position_ratio": 0.6
        if level == "strong"
        else 0.3
        if level == "neutral"
        else 0.15,
        "profit_effect": profit,
        "break_rate": br,
        "source": market_temp.get("source"),
        "source_time": market_temp.get("pool_source_time"),
        "hits": [
            k + "：" + (str(v) if v is not None else "数据不足")
            for k, v in components.items()
        ],
    }


# ---------------- 三层条件概率模型：板块轮动力评分（第二层） ----------------
# 2026-09-11 新增：板块评分作为选股前置过滤器，板块评分<阈值的板块内个股不纳入候选池


def compute_sector_rotation_score(
    sector_names: list,
    sector_flow_data: list,
    sector_confirmation_map: dict,
    sector_chg5_med: float | None,
    seesaw: dict,
    cfg: dict,
    news=None,
) -> dict:
    """资金35/生命周期25/龙头20/消息20；单日资金、近5日轮动为明确代理指标。"""
    flow = {r.get("name"): r for r in (sector_flow_data or []) if isinstance(r, dict)}
    components = {"fund": None, "lifecycle": None, "leader": None, "news": None}
    rows = [flow.get(name) for name in sector_names]
    if rows and all(r and isinstance(r.get("main_inflow"), (float, int)) for r in rows):
        components["fund"] = round(
            sum(
                35
                if r["main_inflow"] > 1e8
                else 20
                if r["main_inflow"] > 0
                else 17.5
                if r["main_inflow"] == 0
                else 0
                for r in rows
            )
            / len(rows),
            2,
        )
    if sector_chg5_med is not None:
        components["lifecycle"] = (
            25
            if sector_chg5_med <= -4
            else 20
            if sector_chg5_med <= 0
            else 10
            if sector_chg5_med < 4
            else 5
            if sector_chg5_med < 8
            else 0
        )
    leaders = [sector_confirmation_map.get(name) for name in sector_names]
    if leaders and all(r and r.get("core_avg_pct") is not None for r in leaders):
        components["leader"] = round(
            sum(max(0, min(20, 5 + r["core_avg_pct"] * 5)) for r in leaders)
            / len(leaders),
            2,
        )
    if news is not None:
        catalyst = any(
            any(name in str(item.get("title", "")) for name in sector_names)
            and any(
                word in str(item.get("title", ""))
                for word in ("涨价", "突破", "订单", "利好", "中标")
            )
            for item in news
        )
        components["news"] = 20 if catalyst else 0
    valid = sum(v is not None for v in components.values())
    weights = {"fund": 35, "lifecycle": 25, "leader": 20, "news": 20}
    available_weight = sum(weights[k] for k, v in components.items() if v is not None)
    score = (
        round(
            sum(v for v in components.values() if v is not None)
            / available_weight
            * 100,
            2,
        )
        if available_weight
        else None
    )
    return {
        "score": score,
        "level": "unknown"
        if score is None
        else "strong"
        if score >= 70
        else "neutral"
        if score >= 40
        else "weak",
        "components": components,
        "valid_components": valid,
        "data_insufficient": not valid,
        "partial": valid < 4,
        "available_weight": available_weight,
        "normalization_note": f"基于 {valid}/4 分项，按已有权重归一",
        "filtered": score is not None and score < 40,
        "weights": {"fund": 35, "lifecycle": 25, "leader": 20, "news": 20},
        "hits": [
            "资金=当日净流向代理；生命周期=近5日成分股涨跌代理（不冒充真实主力阶段）"
        ],
    }


# ---------------- 利率环境（外部美债 + 国内流动性）与六维结构协同/背离（2026-09-13 v73 重构） ----------------
# 设计原则（用户明确要求，务必遵守）：
#   1. 不新增第 7 个维度——六维（tech/chip/fund/news/sentiment/sector）仍是唯一评分框架；
#      本模块只描述六维之间的"结构关系"与"个股对环境的暴露度"，不产生新维度。
#   2. 不做"统一权重再分配"，不写死任何赛道/行业名单与固定加分系数；
#      个股差异完全由【该股六维分值结构 + 该股自身真实数据（PB/资金流/市值/量能）】推断。
#   3. 趋势与个股的关系是核心（用户强调：看趋势更能找到合适股票，但个股也有其特点）：
#        · 趋势组 trend = tech 技术 + sector 板块（趋势/轮动是否站在它这边）
#        · 个股组 own   = chip 筹码 + fund 资金（个股自身筹码/资金特点）
#        · 催化组 cata  = news 消息 + sentiment 情绪（主题弹性，最依赖远期故事）
#      趋势强且个股组确认 → 健康共振（趋势与个股相互印证）；
#      趋势强而个股组背离 → 危险背离（趋势是板块/大盘给的，个股自身筹码资金不支持，
#                            易高开低走/次日兑现）；
#      个股组强而趋势弱 → 独立行情（个股有自身特点，需催化确认才可持续）。
#   4. 环境只提供"压力类型"，个股对压力的暴露度由自身数据决定：
#        duration 远期贴现压力（美债利率上行的主传导）
#        valuation 估值压制压力（高利率压高估值）
#        funding 资金链压力（国内资金面收紧/汇率贬值→外资流出）
#      高 duration 暴露=靠远期故事/主题弹性（catalyst 强而 own 弱、PB 高）；
#      高 valuation 暴露=PB 高（真实估值数据，不看行业标签）；
#      高 funding 暴露=主力资金弱/净流出、缩量、小市值。
#   5. 全程确定性：相同数据→相同结构与相同调整；调整额有上限、可追溯（写入 base_gap_detail.hits）。


def fetch_domestic_liquidity(force: bool = False) -> dict:
    """国内流动性 + 人民币汇率（仅用于利率环境判定，确定性取数）。
    · Shibor：东财 RPT_IMP_INTRESTRATEN（上海银行同业拆借市场），隔夜/1周/1月/3月 + 5日变化
    · 汇率：新浪外汇日K（在岸人民币 USDCNY），5日变化（USDCNY 上行=人民币贬值=外资流出压力）
    A 股流动性更受国内资金面驱动，美债主要通过汇率/外资间接传导，故两者都纳入环境判定。
    返回 {shibor:{...}, cny:{...}, available: bool}；任一子项缺失时 available 仍可能为 True（部分可用）。
    """
    out: dict = {"shibor": {}, "cny": {}, "available": False}
    days = 8  # 取足够天数用于 5 日趋势
    # 1) Shibor
    try:
        url = (
            "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_IMP_INTRESTRATEN"
            "&columns=ALL&pageSize=200&sortColumns=REPORT_DATE&sortTypes=-1"
            "&filter=(MARKET_CODE%3D%22001%22)"
        )
        raw = http_get(url, force=force)
        d = json.loads(raw)
        rows = (d.get("result") or {}).get("data") or []
        by_date: dict = {}
        for r in rows:
            dt = str(r.get("REPORT_DATE") or "")[:10]
            per = str(r.get("REPORT_PERIOD") or "")
            if not dt or not per:
                continue
            by_date.setdefault(dt, {})[per] = _num(r.get("IR_RATE"))
        dates = sorted(by_date.keys(), reverse=True)[:days]
        if dates:
            latest = by_date[dates[0]]
            sh = {
                "date": dates[0],
                "on": latest.get("隔夜(O/N)"),
                "w1": latest.get("1周(1W)"),
                "m1": latest.get("1月(1M)"),
                "m3": latest.get("3月(3M)"),
                "chg_on_5d": None,
                "chg_m3_5d": None,
            }
            if len(dates) >= 2:
                old = by_date[dates[min(len(dates) - 1, 5)]]
                if sh["on"] is not None and old.get("隔夜(O/N)") is not None:
                    sh["chg_on_5d"] = round(
                        (sh["on"] - old.get("隔夜(O/N)")) * 100, 2
                    )  # bp
                if sh["m3"] is not None and old.get("3月(3M)") is not None:
                    sh["chg_m3_5d"] = round(
                        (sh["m3"] - old.get("3月(3M)")) * 100, 2
                    )  # bp
            out["shibor"] = sh
    except Exception as e:
        out["shibor"] = {"error": str(e)[:80]}
    # 2) 人民币汇率（在岸 USDCNY）
    try:
        url = (
            "https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_x=/"
            "NewForexService.getDayKLine?symbol=fx_susdcny"
        )
        raw = http_get(url, decode="gbk", force=force)
        m = re.search(r"\((.*)\)", raw, re.S)
        seq = (m.group(1).strip().strip('"') if m else raw) or ""
        parts = [p for p in seq.split("|") if p.strip()]
        closes = []
        for p in parts[-days:]:
            f = p.split(",")
            if len(f) >= 5:
                closes.append({"date": f[0], "close": _safe_float(f[4])})
        if closes:
            last = closes[-1]
            cny = {
                "date": last["date"],
                "last": round(_num(last["close"]), 4),
                "chg_5d_pct": None,
            }
            if len(closes) >= 2 and closes[0]["close"]:
                cny["chg_5d_pct"] = round(
                    (last["close"] - closes[0]["close"]) / closes[0]["close"] * 100, 3
                )
            out["cny"] = cny
    except Exception as e:
        out["cny"] = {"error": str(e)[:80]}
    out["available"] = bool(
        out.get("shibor", {}).get("m3") is not None or out.get("cny", {}).get("last")
    )
    LAST_GOOD["domestic_liquidity"] = out
    return out


def detect_rate_environment(us_yield: float, liquidity: dict, cfg: dict) -> dict:
    """确定性判定利率环境，输出"压力类型"而非"维度权重"。
    返回 {active, level, external, domestic, pressures{duration,valuation,funding}, desc, hits}。
    · external：美债收益率相对阈值 → duration/valuation 压力
    · domestic：Shibor 趋势（收紧/放松）+ 人民币汇率（贬值/升值）→ funding 压力
    相同输入→相同输出，不依赖任何行业/个股信息。
    """
    rc = cfg.get("rate_environment") or {}
    if not rc.get("enabled", True):
        return {
            "active": False,
            "level": "neutral",
            "external": {},
            "domestic": {},
            "pressures": {"duration": 0.0, "valuation": 0.0, "funding": 0.0},
            "desc": "利率环境判定未启用",
            "hits": [],
        }
    hits: list = []
    # ---- 外部：美债收益率 ----
    th = float(rc.get("us_yield_threshold", 4.0))
    hi = float(rc.get("us_yield_high", 4.5))
    ext_p = 0.0
    if us_yield and us_yield >= th:
        if us_yield >= hi:
            ext_p = 1.0
        else:
            ext_p = round(
                0.4 + 0.6 * ((us_yield - th) / (hi - th) if hi > th else 1.0), 3
            )
        hits.append(f"美债收益率{us_yield:.2f}%(≥{th:.1f}%)，远期贴现与估值压力上升")
    external = {"us_yield": us_yield, "pressure": round(ext_p, 3), "active": ext_p > 0}
    # ---- 国内：Shibor 趋势 + 汇率 ----
    sh = (liquidity or {}).get("shibor") or {}
    cny = (liquidity or {}).get("cny") or {}
    dom_p = 0.0
    dom_notes: list = []
    chg_m3 = sh.get("chg_m3_5d")
    if chg_m3 is not None:
        tighten = float(rc.get("shibor_3m_tighten_bp", 5.0))
        ease = float(rc.get("shibor_3m_ease_bp", -5.0))
        if chg_m3 >= tighten:
            dom_p += 0.5
            dom_notes.append(f"3月Shibor {sh.get('m3')}%（5日+{chg_m3}bp，资金面收紧）")
        elif chg_m3 <= ease:
            dom_notes.append(f"3月Shibor {sh.get('m3')}%（5日{chg_m3}bp，资金面转松）")
    chg_cny = cny.get("chg_5d_pct")
    dep = float(rc.get("cny_depreciate_pct", 0.5))
    if chg_cny is not None:
        if chg_cny >= dep:
            dom_p += 0.5
            dom_notes.append(f"人民币5日贬值{chg_cny:.2f}%（外资流出压力）")
        elif chg_cny <= -dep:
            dom_notes.append(f"人民币5日升值{abs(chg_cny):.2f}%（外资流入倾向）")
    dom_p = round(min(dom_p, 1.0), 3)
    domestic = {
        "shibor": sh,
        "cny": cny,
        "pressure": dom_p,
        "active": dom_p > 0,
        "notes": dom_notes,
    }
    hits.extend(dom_notes)
    # ---- 压力类型 ----
    pressures = {
        "duration": round(ext_p, 3),  # 远期贴现：美债主导
        "valuation": round(ext_p, 3),  # 估值压制：美债主导
        "funding": round(dom_p, 3),  # 资金链/外资：国内流动性主导
    }
    active = max(pressures.values()) > 0
    if not active:
        level = "low_rate"
        desc = "外部利率与国内流动性均无收紧压力，六维结构按默认解读"
    elif ext_p >= 0.8 or dom_p >= 1.0:
        level = "high"
        desc = "利率/流动性高压环境：远期故事与高估值承压，资金面偏紧，个股需自身资金与筹码确认"
    else:
        level = "elevated"
        desc = "利率/流动性偏紧环境：资本更看重当期确定性与估值安全边际，主题弹性需个股数据确认"
    return {
        "active": active,
        "level": level,
        "external": external,
        "domestic": domestic,
        "pressures": pressures,
        "desc": desc,
        "hits": hits,
    }


def compute_dim_structure_raw(
    six_dim: dict, stock: dict, env: dict, cfg: dict
) -> dict | None:
    """第一段：计算该股六维的原始结构分值与环境暴露度（不判定关系，不做调整）。
    分组：趋势组 trend=tech+sector；个股组 own=chip+fund；催化组 catalyst=news+sentiment。
    暴露度全部来自该股自身真实数据（PB/主力资金/市值/量比），不看行业标签。
    返回 {trend, own, catalyst, gap, exposure}。
    """
    rc = cfg.get("rate_environment") or {}
    sd = six_dim or {}
    if any(
        not isinstance((sd.get(k) or {}).get("score"), (int, float))
        for k in ("tech", "chip", "fund", "news", "sentiment", "sector")
    ):
        return None  # Unknown fund/chip/etc cannot be imputed as zero and used as resonance evidence.

    def _sc(k: str) -> float:
        return _num((sd.get(k) or {}).get("score"))

    trend = round((_sc("tech") + _sc("sector")) / 2, 1)
    own = round((_sc("chip") + _sc("fund")) / 2, 1)
    catalyst = round((_sc("news") + _sc("sentiment")) / 2, 1)
    gap = round(trend - own, 1)  # 正=趋势强于个股；负=个股强于趋势

    # 估值暴露（高 PB 在利率压力下受压）
    pb = _num(stock.get("_pb"))
    pb_hi = float(rc.get("high_pb_ref", 6.0))
    pb_lo = float(rc.get("low_pb_ref", 1.5))
    valuation_exposure = (
        round(max(0.0, min((pb - pb_lo) / (pb_hi - pb_lo), 1.0)), 3) if pb > 0 else 0.0
    )
    # 远期故事依赖：催化组强而个股组弱（靠主题弹性）
    duration_exposure = round(
        max(
            0.0,
            min(
                (catalyst / 100.0)
                * (1.0 - own / 100.0)
                * (0.6 + 0.4 * valuation_exposure),
                1.0,
            ),
        ),
        3,
    )
    # 资金链：主力资金弱/净流出、缩量、小市值 → 依赖外部融资
    inflow_pct = _num(stock.get("main_inflow_pct"))
    vol_ratio = _num(stock.get("vol_ratio"))
    mktcap = _num(stock.get("_mktcap_bn"))
    funding_raw = 0.0
    if inflow_pct <= 0:
        funding_raw += 0.5
    if vol_ratio and vol_ratio < 1.0:
        funding_raw += 0.25
    if 0 < mktcap < float(rc.get("smallcap_ref", 60.0)):
        funding_raw += 0.25
    funding_exposure = round(max(0.0, min(funding_raw, 1.0)), 3)
    return {
        "trend": trend,
        "own": own,
        "catalyst": catalyst,
        "gap": gap,
        "pb": round(pb, 2),
        "exposure": {
            "duration": duration_exposure,
            "valuation": valuation_exposure,
            "funding": funding_exposure,
        },
    }


def _pctile_rank(vals: list, v: float) -> float:
    """池内分位（0~1，确定性）。vals 为同池所有候选的同一组原始分值。"""
    if not vals:
        return 0.5
    n = len(vals)
    below = sum(1 for x in vals if x < v)
    equal = sum(1 for x in vals if x == v)
    return round((below + 0.5 * equal) / n, 4)


def finalize_dim_structure(
    raw_map: dict, env: dict, cfg: dict, pool: dict | None = None
) -> dict:
    """第二段：按【候选池内相对分位】判定结构关系并计算结构调整。
    关键：六维各维的评分基线不同（tech 从 0 累加、chip/fund 从 50 起算），
    直接比较趋势组与个股组的绝对分值会系统性失真（几乎所有票都会被判为个股强）。
    因此改用池内相对分位（不看行业标签、不用写死的绝对阈值）：
      · 两组分位都高 → resonance 共振
      · 趋势分位明显高于个股分位 → trend_led_divergence 趋势领先背离
      · 个股分位明显高于趋势分位 → own_led_divergence 个股独立
      · 两组分位都低 → weak_both 双弱
    池太小（<5 只）时回退为中性判定，避免小样本分位不稳定。
    返回 {code: 完整结构 dict}。
    """
    rc = cfg.get("rate_environment") or {}
    p = (env or {}).get("pressures") or {}
    p_dur = _num(p.get("duration"))
    p_val = _num(p.get("valuation"))
    p_fun = _num(p.get("funding"))
    active = bool((env or {}).get("active"))

    strong_pct = float(rc.get("rank_strong_pctile", 0.6))
    weak_pct = float(rc.get("rank_weak_pctile", 0.4))
    gap_pct = float(rc.get("rank_gap_pctile", 0.15))
    pool_n = len(raw_map)
    trend_vals = [r["trend"] for r in raw_map.values()]
    own_vals = [r["own"] for r in raw_map.values()]
    use_rank = pool_n >= int(rc.get("rank_min_pool", 5))

    out: dict = {}
    for code, raw in raw_map.items():
        trend, own, catalyst = raw["trend"], raw["own"], raw["catalyst"]
        exp = raw.get("exposure") or {}
        trend_pct = _pctile_rank(trend_vals, trend) if use_rank else 0.5
        own_pct = _pctile_rank(own_vals, own) if use_rank else 0.5
        if not use_rank:
            relation = "neutral"
        elif trend_pct >= strong_pct and own_pct >= strong_pct:
            relation = "resonance"
        elif trend_pct - own_pct >= gap_pct:
            relation = "trend_led_divergence"
        elif own_pct - trend_pct >= gap_pct:
            relation = "own_led_divergence"
        elif trend_pct <= weak_pct and own_pct <= weak_pct:
            relation = "weak_both"
        else:
            relation = "neutral"

        adj = 0.0
        hits: list = []
        # 文案统一用“池内分位”表述，避免绝对分值因各维基线不同而产生误导
        _tp = f"{trend_pct:.0%}"
        _op = f"{own_pct:.0%}"
        if relation == "resonance":
            b = float(rc.get("resonance_bonus", 1.5))
            adj += b
            hits.append(
                f"结构共振(趋势组池内分位{_tp}/个股组{_op}均居前，技术板块与筹码资金相互确认)+{b:.1f}"
            )
        elif relation == "trend_led_divergence":
            pen = float(rc.get("trend_divergence_penalty", 2.0))
            mult = 1.0 + p_dur  # 环境压力越大，背离越危险
            d = round(pen * mult, 2)
            adj -= d
            hits.append(
                f"趋势-个股背离(趋势组分位{_tp}居前但筹码资金{_op}不确认)-{d:.1f}"
                f"{'(利率环境放大背离风险)' if p_dur > 0 else ''}"
            )
        elif relation == "own_led_divergence":
            if catalyst >= float(rc.get("catalyst_confirm", 52.0)):
                b = float(rc.get("idiosyncrasy_catalyst_bonus", 1.0))
                adj += b
                hits.append(
                    f"个股独立强势(筹码资金分位{_op}居前、强于趋势)且催化确认+{b:.1f}"
                )
            else:
                pen = float(rc.get("idiosyncrasy_nocatalyst_penalty", 1.5))
                adj -= pen
                hits.append(f"个股独立强势(筹码资金分位{_op})但缺催化支撑-{pen:.1f}")
        elif relation == "weak_both":
            hits.append(f"趋势与个股双弱(趋势组分位{_tp}/个股组分位{_op})，无结构优势")

        # 环境暴露惩罚：只有环境对应压力存在时才生效（个股差异由各自暴露度决定）
        if active:
            wd = (
                float(rc.get("duration_weight", 3.0))
                * _num(exp.get("duration"))
                * p_dur
            )
            if wd > 0:
                adj -= wd
                hits.append(
                    f"远期故事依赖度高(暴露{_num(exp.get('duration')):.2f})×利率压力-{wd:.1f}"
                )
            wv = (
                float(rc.get("valuation_weight", 1.5))
                * _num(exp.get("valuation"))
                * p_val
            )
            if wv > 0:
                adj -= wv
                hits.append(
                    f"高估值暴露(PB={_num(raw.get('pb')):.1f})×利率压力-{wv:.1f}"
                )
            wf = float(rc.get("funding_weight", 1.5)) * _num(exp.get("funding")) * p_fun
            if wf > 0:
                adj -= wf
                hits.append(
                    f"资金链偏弱(暴露{_num(exp.get('funding')):.2f})×国内流动性压力-{wf:.1f}"
                )
            # 确定性溢价：自身筹码资金真实强时，压力环境反而是相对优势
            if own_pct >= float(rc.get("certainty_own_pctile", 0.75)) and p_dur > 0:
                cb = float(rc.get("certainty_bonus", 1.5)) * p_dur
                adj += cb
                hits.append(f"筹码资金自身确认强×压力环境确定性溢价+{cb:.1f}")

        adj_max = float(rc.get("adj_max", 4.0))
        adj = round(max(-adj_max, min(adj, adj_max)), 2)
        struct_score = round(
            max(
                0.0,
                min(
                    50.0
                    + adj * 8.0
                    + (own_pct - 0.5) * 40.0
                    + (trend_pct - 0.5) * 40.0,
                    100.0,
                ),
            ),
            1,
        )
        out[code] = {
            **raw,
            "relation": relation,
            "idiosyncrasy": round(own - trend, 1),
            "trend_pct": trend_pct,
            "own_pct": own_pct,
            "adj": adj,
            "structure_score": struct_score,
            "active": active,
            "hits": hits,
        }
    return out


# 目标：消除 LLM 采样随机性对“选哪只、排序、概率”的影响。
# 原则：base_gap_prob 由纯确定性公式从行情/技术面/消息面计算，LLM 只允许在其基础上 ±adjust_max 微调。
# 权重/阈值全部从 cfg 读取，自动复盘一键应用后同样生效。


def _match_news_hits(stock: dict, news: list, cfg: dict) -> int:
    """统计公司直接点名、代码/别名命中、产业链映射和行业泛消息；保持确定性。"""
    step = float(cfg["thresholds"].get("news_bonus_step", 2.5))
    name = str(stock.get("name") or "").strip()
    code = str(stock.get("code") or stock.get("c") or "").strip()
    hybk = str(stock.get("hybk") or stock.get("industry") or "").strip()
    aliases = stock.get("aliases") or stock.get("alias") or []
    if isinstance(aliases, str):
        aliases = re.split(r"[,，/、 ]+", aliases)
    words = [w for w in [name, code, hybk, *aliases] if w and len(w) >= 2]
    if not words or not news:
        return 0
    hits = 0.0
    for it in news:
        if not isinstance(it, dict) or it.get("error"):
            continue
        text = " ".join(
            str(it.get(k) or "") for k in ("text", "title", "summary", "name")
        ).lower()
        if not text:
            continue
        related = {str(x) for x in (it.get("stocks") or [])}
        related.update(str(x) for x in (it.get("impact_stocks") or []))
        entities = [str(x).lower() for x in (it.get("company_entities") or [])]
        mapped = [
            str(x)
            for x in (it.get("mapped_sectors") or []) + (it.get("impact_sectors") or [])
        ]
        direct = code and (code in related or code.lower() in text)
        named = any(w.lower() in text for w in words if w != hybk)
        sector = bool(hybk and any(ms and ms in hybk for ms in mapped))
        entity_sector = bool(
            entities
            and hybk
            and any(e in text and any(ms in hybk for ms in mapped) for e in entities)
        )
        if direct or named:
            hits += step
        elif sector or entity_sector:
            # 产业链映射低于直接点名，避免海外龙头消息把整个行业过度加热。
            hits += step * 0.5
    return hits


def _match_negative_news(stock: dict, news: list, cfg: dict) -> int:
    """匹配与个股/行业相关的利空消息，返回命中条数；不把泛市场利空误投射到个股。"""
    bad_terms = (
        "业绩预减",
        "预亏",
        "亏损",
        "同比下降",
        "下滑",
        "减持",
        "立案",
        "处罚",
        "警示",
        "退市",
        "风险提示",
        "诉讼",
        "冻结",
        "商誉减值",
        "问询函",
        "监管调查",
        "临床失败",
    )
    name = str(stock.get("name") or "").strip().lower()
    code = str(stock.get("code") or "").strip().lower()
    hybk = str(stock.get("hybk") or stock.get("industry") or "").strip().lower()
    hits = 0
    for item in news or []:
        if not isinstance(item, dict) or item.get("error"):
            continue
        text = " ".join(
            str(item.get(k) or "") for k in ("title", "text", "summary", "name")
        ).lower()
        related = {
            str(x).lower()
            for x in (item.get("stocks") or []) + (item.get("impact_stocks") or [])
        }
        entity_match = (
            bool(name and len(name) >= 2 and name in text)
            or bool(code and code in text)
            or code in related
        )
        sector_match = bool(hybk and hybk in text)
        tone_bad = str(item.get("tone") or "") == "利空"
        if (entity_match or sector_match) and (
            tone_bad or any(term in text for term in bad_terms)
        ):
            hits += 1
    return hits


def compute_base_gap_prob(
    stock: dict, tech: dict, cfg: dict, news: list | None = None
) -> tuple:
    """确定性计算次日高开基础概率（0-100）。返回 (prob, 依据字典)。
    输入必须是冻结快照（score/reasons/flags 已算好），同一份输入永远返回同一结果。"""
    w = cfg["weights"]
    t = cfg["thresholds"]
    d = cfg.get("decision") or {}
    # 2026-09-11 概率校准：优先使用 prob_calibration 配置的校准锚点，使系统概率更接近实际命中率
    pc = cfg.get("prob_calibration") or {}
    if pc.get("enabled", False):
        base_min = float(pc.get("base_min", 35.0))
        base_max = float(pc.get("base_max", 72.0))
        base_soft_cap = float(pc.get("base_soft_cap", 75.0))
        raw_full = float(pc.get("raw_full_scale", 14.0))
        raw_mid = float(pc.get("raw_mid", 9.0))
        raw_low = float(pc.get("raw_low", 4.0))
        prob_at_low = float(pc.get("prob_at_low", 45.0))
        prob_at_mid = float(pc.get("prob_at_mid", 58.0))
    else:
        base_min = float(d.get("base_min", 62.0))
        base_max = float(d.get("base_max", 92.0))
        base_soft_cap = float(d.get("base_soft_cap", 94.0))
        raw_full = float(d.get("raw_full_scale", 14.0))
        raw_mid = float(d.get("raw_mid", 9.0))
        raw_low = float(d.get("raw_low", 4.0))
        prob_at_low = float(d.get("prob_at_low", 70.0))
        prob_at_mid = float(d.get("prob_at_mid", 82.0))
    news_max_bonus = float(d.get("news_max_bonus", 1.5))
    limit_up_bonus_cap = float(d.get("limit_up_bonus_cap", 2.5))
    detail: dict = {"components": {}, "hits": []}

    # 1) 技术面/资金/量价硬指标（确定性）
    comp: dict = {}
    _num(stock.get("score"))
    pct = _num(stock.get("pct"))
    main_inflow = _num(stock.get("main_inflow"))
    inflow_pct = _num(stock.get("main_inflow_pct"))
    turnover = _num(stock.get("turnover"))
    vol_ratio = _num(stock.get("vol_ratio"))
    flags = stock.get("flags") or {}
    tech = tech or {}
    # ---- 缩量环境判定（2026-08-21 用户补充：行情不好=市场缩量=存量博弈） ----
    # 大盘缩量：stock._market_vol_ratio 由 analyze_pool 用上证指数当日量/20日均量传入（<market_vol_shrink）
    market_vol_ratio = _num(stock.get("_market_vol_ratio"))
    market_shrink = bool(stock.get("_market_shrink")) or (
        market_vol_ratio > 0
        and market_vol_ratio < float(t.get("market_vol_shrink", 0.85))
    )
    # 个股缩量：量比 < stock_vol_shrink（个股自身缩量 + 大盘缩量双维度才加倍）
    stock_shrink = 0 < vol_ratio < float(t.get("stock_vol_shrink", 0.9))
    shrink_both = (
        market_shrink and stock_shrink
    )  # 双维度同时成立 → 存量博弈强化（补涨/分歧加倍）
    # ---- 2026-09-07 三阶段市场判定读取（自适应牛熊规律） ----
    # main_rise：牛市主升→兑现惩罚减轻/豁免，趋势延续加分
    # weak：熊市弱市→兑现惩罚加重，趋势反转/超跌修复加分
    # rotation：震荡轮动→正常惩罚，板块轮动补涨加分
    market_regime = str(stock.get("_market_regime") or "rotation")
    is_main_rise = market_regime == "main_rise"
    is_weak = market_regime == "weak"

    if main_inflow > 0:
        comp["gp_inflow"] = float(w.get("gp_inflow", 1.5))
        detail["hits"].append("主力净流入")
    if inflow_pct >= float(t.get("inflow_pct_strong", 3.0)):
        comp["gp_inflow_pct"] = float(w.get("gp_inflow_pct", 1.0))
        detail["hits"].append("资金占比强")
    if (
        float(t.get("vol_ratio_min", 1.2))
        <= vol_ratio
        <= float(t.get("vol_ratio_max", 2.5))
    ):
        comp["gp_vol_ratio"] = float(w.get("gp_vol_ratio", 1.5))
        detail["hits"].append("温和放量")
    if (
        float(t.get("turnover_min", 3.0))
        <= turnover
        <= float(t.get("turnover_max", 8.0))
    ):
        comp["gp_turnover"] = float(w.get("gp_turnover", 1.0))
        detail["hits"].append("换手适中")
    if tech.get("bull_align") and tech.get("above_ma20"):
        comp["gp_bull"] = float(w.get("gp_bull", 1.5))
        detail["hits"].append("均线多头站上20日")
    if tech.get("macd_gold_cross") and tech.get("macd_above_zero"):
        comp["gp_macd"] = float(w.get("gp_macd", 1.0))
        detail["hits"].append("MACD零上金叉")
    if tech.get("chip_conc", 0) >= float(t.get("chip_conc_threshold", 0.6)) or tech.get(
        "above_chip_band"
    ):
        comp["gp_chip"] = float(w.get("gp_chip", 1.0))
        detail["hits"].append("筹码集中/突破密集区")
    tail = stock.get("tail") or {}
    if tail and not tail.get("error"):
        tail_chg = _num(tail.get("tail_chg"))
        last5 = _num(tail.get("last5_chg"))
        tail_vol = _num(tail.get("tail_vol_ratio"))
        # 尾盘温和推升（尾盘涨幅>0 且 <1.5，最后5分钟非暴力拉升）＝吸筹
        if tail_chg > 0.1 and tail_chg < 1.5 and last5 < 2.5 and tail_vol > 0.15:
            comp["gp_tail_push"] = float(w.get("gp_tail_push", 0.8))
            detail["hits"].append("尾盘温和推升吸筹")
        if last5 >= 4:
            comp["gp_tail_pump"] = -1.0
            detail["hits"].append("尾盘暴力拉升(诱多减分)")
    if flags.get("oversold") and tech.get("oversold_signals", 0) >= 2:
        comp["gp_oversold"] = float(w.get("gp_oversold", 0.5))
        detail["hits"].append("超跌反弹组合")
    # 超跌多日反弹（近5日跌超阈值+连续下跌）：低位吸筹次日可能拉起（2026-08-21 用户补充）
    chg5_t = float(tech.get("chg_5d", 0))
    consec_down_t = int(tech.get("consec_down_days", 0))
    if (
        flags.get("oversold")
        and chg5_t <= -float(t.get("oversold_multi_min", 4.0))
        and consec_down_t >= int(t.get("oversold_consec_days", 2))
    ):
        comp["gp_oversold_multi"] = float(w.get("gp_oversold_multi", 0.5))
        detail["hits"].append("超跌多日")
    if int(tech.get("consec_small_up_days", 0)) >= int(
        t.get("consec_small_up_days", 2)
    ) and chg5_t <= float(t.get("consec_small_up_chg5_max", 8.0)):
        comp["gp_small_up"] = float(w.get("consecutive_small_up_bonus", 1.0))
        detail["hits"].append("连续小涨(温和启动)")
    if (
        tech.get("pullback_recover")
        and tech.get("bull_align")
        and tech.get("above_ma20")
    ):
        comp["gp_pullback_recover"] = float(w.get("pullback_recover_bonus", 2.0))
        detail["hits"].append("上升趋势回踩后转强")
    # ---- 14:30 预测收盘状态（确定性代理，不把盘中数据伪装成收盘事实） ----
    # 目标是预测“今日最终收盘质量”，再服务于次日9:30-9:50窗口概率；收盘前只使用已知盘口/尾盘数据。
    close_now = _num(stock.get("last")) or _num(tech.get("last"))
    day_high = _num(stock.get("high")) or _num(tech.get("high"))
    day_low = _num(stock.get("low")) or _num(tech.get("low"))
    close_pos = (
        ((close_now - day_low) / (day_high - day_low))
        if close_now and day_high > day_low
        else 0.5
    )
    tail_chg_f = _num(tail.get("tail_chg")) if tail and not tail.get("error") else 0
    last5_f = _num(tail.get("last5_chg")) if tail and not tail.get("error") else 0
    close_state = "震荡收盘"
    close_adj = 0.0
    if last5_f >= 4 or (tail_chg_f >= 2.5 and close_pos >= 0.8):
        close_state = "尾盘冲高回落风险"
        close_adj = -2.0
        detail["hits"].append("14:30后尾盘拉升过快(收盘兑现风险)")
    elif close_pos >= 0.75 and tail_chg_f > 0:
        close_state = "预测强势收盘"
        close_adj = 1.5
        detail["hits"].append("14:30预测强势收盘")
    elif close_pos <= 0.35 and tail_chg_f <= 0:
        close_state = "预测弱势收盘"
        close_adj = -2.0
        detail["hits"].append("14:30预测弱势收盘")
    else:
        detail["hits"].append("14:30预测震荡收盘")
    comp["gp_predicted_close"] = close_adj
    detail["predicted_close"] = {
        "state": close_state,
        "confidence": "high"
        if (close_pos >= 0.75 or close_pos <= 0.35) and abs(tail_chg_f) > 0.1
        else "medium",
        "as_of": "盘中快照",
        "close_pos": round(close_pos, 3),
        "tail_chg": round(tail_chg_f, 2),
        "last5_chg": round(last5_f, 2),
        "needs_close_confirmation": True,
    }
    # 缩量存量博弈时，小盘/微盘在流动性正常且筹码不差时提高弹性优先级。
    mktcap_pred = _num(stock.get("_mktcap_bn"))
    if (
        market_shrink
        and 0 < mktcap_pred <= float(t.get("smallcap_max", 100.0))
        and turnover > 0.5
        and not flags.get("dump")
    ):
        comp["gp_smallcap_shrink"] = float(w.get("gp_smallcap_shrink", 0.8))
        detail["hits"].append(f"大盘缩量小盘弹性+{comp['gp_smallcap_shrink']:.1f}")
    if int(tech.get("consec_big_up_days", 0)) >= int(
        t.get("consec_big_up_days", 2)
    ) and chg5_t >= float(t.get("consec_big_up_chg5", 8.0)):
        detail["chase_risk"] = True
        detail["hits"].append("连续大涨追高风险⚠")
    # 当日大涨后次日兑现风险：默认降级优先度；强势主升环境可豁免。
    same_day_surge = pct > float(t.get("same_day_surge_pct", 6.0))
    if same_day_surge:
        detail["same_day_surge_risk"] = True
        detail["hits"].append("当日大涨兑现风险⚠")
    # 综合兑现风险：近3日急涨、近20日累计过热、近20日涨停过密，作为软风险不硬排除。
    chg3_t = float(tech.get("chg_3d", 0) or 0)
    chg20_t = float(tech.get("chg_20d", 0) or 0)
    zt20_t = int(tech.get("zt20_cnt", 0) or 0)
    if (
        chg3_t >= float(t.get("realize_chg3_hot", 8.0))
        or chg20_t >= float(t.get("realize_chg20_hot", 35.0))
        or zt20_t >= int(t.get("realize_zt20_hot", 5))
    ):
        detail["momentum_realize_risk"] = True
        detail["hits"].append(
            f"累计涨幅/涨停过密兑现风险⚠(3日{chg3_t:.1f}%/20日{chg20_t:.1f}%/20日涨停{zt20_t}次)"
        )
    negative_hits = _match_negative_news(stock, news or [], cfg)
    if negative_hits:
        detail["negative_news_risk"] = True
        detail["negative_news_hits"] = negative_hits
        detail["hits"].append(f"相关利空消息{negative_hits}条⚠")

    # ---- 板块确认：前5强、涨停、核心表现与资金同步 ----
    sector_confirmation = stock.get("_sector_confirmation") or {}
    if sector_confirmation.get("available"):
        if sector_confirmation.get("confirmed"):
            bonus = float(w.get("gp_sector_confirm", 1.0))
            comp["gp_sector_confirm"] = bonus
            detail["hits"].append(
                f"板块确认充分(前5强{sector_confirmation.get('top5_avg_pct'):.1f}%/涨停{sector_confirmation.get('limit_up_count')}家/资金同步{sector_confirmation.get('fund_sync_ratio'):.0%})"
            )
        else:
            detail["hits"].append("板块确认不足(核心股/涨停/资金未同步)")

    # ---- 板块级轮动：跌多补涨 / 涨多分歧（2026-08-21 用户补充，缩量存量博弈核心规律） ----
    # 板块近5日累计跌幅超阈值 → 板块补涨预期（前天跌得多的板块次日大概率补涨）；
    # 大盘缩量+个股缩量（双维度）时存量博弈加剧，补涨力度加倍（资金只能从超跌板块里找机会）
    sector_chg5_t = _num(stock.get("_sector_chg5"))
    if sector_chg5_t <= float(t.get("sector_oversold_min", -4.0)):
        bonus = float(w.get("sector_oversold_bonus", 1.5))
        if shrink_both:
            bonus = float(w.get("sector_oversold_bonus_shrink", 3.0))
            comp["gp_sector_oversold"] = bonus
            detail["hits"].append(
                f"板块近5日跌{sector_chg5_t:.1f}%补涨+{bonus:.1f}(缩量强化)"
            )
        else:
            comp["gp_sector_oversold"] = bonus
            detail["hits"].append(f"板块近5日跌{sector_chg5_t:.1f}%补涨+{bonus:.1f}")
    # 业绩支撑板块（半导体/芯片/医药/新能源/军工等）超跌 → 错杀修复（跌多了次日大概率涨，真业绩有资金承接）
    if is_fundamental_stock(stock, cfg) and sector_chg5_t <= float(
        t.get("sector_oversold_min", -4.0)
    ):
        bonus = float(w.get("fundamental_oversold_bonus", 1.5))
        comp["gp_fund_oversold"] = bonus
        detail["hits"].append(f"业绩支撑板块超跌错杀修复+{bonus:.1f}")
    # 前日大涨次日兑现风险：软惩罚（不剔除、不进 raw 分，在概率映射后统一扣分）；
    # 消息快讯命中≥realize_exempt_news 时豁免（板块有持续利好发酵除外）
    prev_pct_t = float(tech.get("prev_pct", 0))
    if prev_pct_t >= float(t.get("prev_pct_hot", 7.0)) and chg5_t >= float(
        t.get("chg5_hot", 12.0)
    ):
        news_hits_t = _match_news_hits(stock, news or [], cfg)
        if news_hits_t >= float(t.get("realize_exempt_news", 1.0)):
            detail["hits"].append("前日大涨但消息发酵(豁免兑现)")
        else:
            detail["realize_risk"] = True
            detail["hits"].append("前日大涨兑现风险⚠")
    # 板块近5日涨幅过大（大涨板块行情不好时次日易兑现）：标记，概率映射后统一扣分
    sector_chg5_t = _num(stock.get("_sector_chg5"))
    if sector_chg5_t >= float(t.get("sector_chg5_hot", 8.0)):
        detail["sector_pump_risk"] = True
        detail["hits"].append("板块近5日大涨⚠")
    # ---- 强度分级（确定性数值比较，细化排序） ----
    if inflow_pct >= 7.5 or main_inflow >= 5e7:
        comp["gp_inflow_strength"] = float(w.get("gp_inflow_strength", 0.5))
        detail["hits"].append("资金强势")
    if 3.0 <= pct <= 9.0:
        comp["gp_pct_strong"] = float(w.get("gp_pct_strong", 0.3))
        detail["hits"].append("涨幅健康强势")
    if 1.5 <= vol_ratio <= 2.5:
        comp["gp_vol_ideal"] = float(w.get("gp_vol_ideal", 0.3))
        detail["hits"].append("量比理想区间")
    if 5.0 <= turnover <= 8.0:
        comp["gp_turnover_ideal"] = float(w.get("gp_turnover_ideal", 0.3))
        detail["hits"].append("换手理想区间")

    # ---- 2026-08-22 溢价回测实证：连板/一字/新高/科技板块/市值/PB 加分（78日牛熊全覆盖 N=6027） ----
    # 回测结论：连板3板+溢价率99%、一字板幅度21%、60日新高98.8%、市值>80亿98%+、科技板块97-100%、PB>6 98.3%
    conn_t = int(tech.get("conn_boards", 0) or 0)
    if conn_t >= int(t.get("conn_boards_high", 4)):
        comp["gp_conn_bonus"] = float(w.get("gp_conn_bonus", 1.0)) + float(
            w.get("gp_conn_high_bonus", 0.5)
        )
        detail["hits"].append(f"{conn_t}连板(高溢价)")
    elif conn_t >= int(t.get("conn_boards_min", 2)):
        comp["gp_conn_bonus"] = float(w.get("gp_conn_bonus", 1.0))
        detail["hits"].append(f"{conn_t}连板")
    # 一字/T字板（近60日高位+当日振幅<3%）——缩量锁筹幅度最大
    if tech.get("one_word") or (
        tech.get("amp_today", 99) < float(t.get("one_word_amp", 3.0))
        and tech.get("pos_in_60d", 0) > 0.8
    ):
        comp["gp_one_word_bonus"] = float(w.get("gp_one_word_bonus", 1.0))
        detail["hits"].append("一字/T字板(缩量锁筹)")
    # 60日新高
    if tech.get("new_high60"):
        comp["gp_newhigh_bonus"] = float(w.get("gp_newhigh_bonus", 0.8))
        detail["hits"].append("60日新高")
    # 科技成长板块（半导体/软件/元件等溢价率97-100%）
    if is_tech_stock(stock, cfg):
        comp["gp_tech_sector_bonus"] = float(w.get("gp_tech_sector_bonus", 0.8))
        detail["hits"].append("科技成长板块")
    # 市值>80亿（用候选池传入 _mktcap，单位亿；若无则跳过）
    mktcap_t = _num(stock.get("_mktcap_bn"))
    if mktcap_t >= float(t.get("highcap_min", 80.0)):
        comp["gp_highcap_bonus"] = float(w.get("gp_highcap_bonus", 0.5))
        detail["hits"].append(f"大市值{mktcap_t:.0f}亿")
    # PB>6（用候选池传入 _pb，若无则跳过）
    pb_t = _num(stock.get("_pb"))
    if pb_t >= float(t.get("highpb_min", 6.0)):
        comp["gp_highpb_bonus"] = float(w.get("gp_highpb_bonus", 0.5))
        detail["hits"].append(f"高PB{pb_t:.1f}")
    # 低位涨停（20日位置<0.3）——回测溢价率仅86.7%，raw 级扣分
    if tech.get("pos_in_60d", 1) < float(t.get("low_pos20_max", 0.3)):
        comp["gp_lowpos_penalty"] = float(w.get("gp_lowpos_penalty", -1.0))
        detail["hits"].append("低位涨停(溢价偏低)")
    # 近20日涨停≥5次（高位连板兑现压力）微扣
    if int(tech.get("zt20_cnt", 0) or 0) >= int(t.get("zt20_max", 5)):
        comp["gp_zt20_penalty"] = float(w.get("gp_zt20_penalty", -0.5))
        detail["hits"].append(f"近20日{tech.get('zt20_cnt')}次涨停(高位压力)")
    # 炸板按大盘环境调权重（回测：上升段炸板99.3%强、下降段93.1%幅度8.9%弱）
    # 大盘 20 日线之上=上升环境（_market_above_ma20 由 analyze_pool 传入）
    market_above_ma20 = bool(stock.get("_market_above_ma20"))
    if str(stock.get("tag") or "") == str(t.get("zhaban_tag", "zb")) or stock.get(
        "is_zhaban"
    ):
        if market_above_ma20:
            comp["gp_zhaban_up_bonus"] = float(w.get("gp_zhaban_up_bonus", 0.8))
            detail["hits"].append("炸板(上升段分歧转一致)")
        else:
            comp["gp_zhaban_down_penalty"] = float(
                w.get("gp_zhaban_down_penalty", -1.5)
            )
            detail["hits"].append("炸板(下降段溢价弱)")
    raw = sum(comp.values())
    # 2) 消息面（权重最高，但只在既有确定性基础上加；不引入新随机源）
    news_bonus = min(_match_news_hits(stock, news or [], cfg), news_max_bonus)
    if news_bonus > 0:
        comp["gp_news"] = news_bonus
        detail["hits"].append(f"消息面命中+{news_bonus:.1f}")
        raw += news_bonus
    # 3) 大盘/板块情绪：涨停家数加成（在 shortlist 组装时由 limit_up_count 传入，存 detail）
    limit_up_count = _num(stock.get("_limit_up_count"))
    if limit_up_count >= float(t.get("limit_up_sentiment_high", 60)):
        lu_bonus = limit_up_bonus_cap
    elif limit_up_count >= float(t.get("limit_up_sentiment_low", 20)):
        lu_bonus = (
            limit_up_bonus_cap
            * (limit_up_count - float(t.get("limit_up_sentiment_low", 20)))
            / (
                float(t.get("limit_up_sentiment_high", 60))
                - float(t.get("limit_up_sentiment_low", 20))
            )
        )
    else:
        lu_bonus = 0.0
    if lu_bonus > 0:
        comp["gp_limit_up"] = round(lu_bonus, 2)
        detail["hits"].append(f"板块情绪+{lu_bonus:.1f}")
        raw += lu_bonus

    # 4) 映射到概率区间（确定性、三锚点分段线性）
    #    raw 0→62（base_min），raw_low→prob_at_low(70)，raw_mid→prob_at_mid(82)，raw_full→base_max(92)
    def _map(raw: float) -> float:
        if raw >= raw_mid:
            return prob_at_mid + (base_max - prob_at_mid) * (
                min(raw, raw_full) - raw_mid
            ) / max(raw_full - raw_mid, 0.01)
        if raw >= raw_low:
            return prob_at_low + (prob_at_mid - prob_at_low) * (raw - raw_low) / max(
                raw_mid - raw_low, 0.01
            )
        return base_min + (prob_at_low - base_min) * min(raw, raw_low) / max(
            raw_low, 0.01
        )

    prob = min(_map(raw), base_soft_cap)
    # 5) 风险项直接压概率（确定性，不用 flags 的布尔加权）
    # 2026-09-07 自适应牛熊：弱市加重兑现惩罚、主升减轻/豁免、震荡正常
    # 阶段惩罚系数：weak=1.3（熊市涨多更易被砸）、main_rise=0.5（牛市趋势延续强）、rotation=1.0
    _phase_mult = 1.3 if is_weak else (0.5 if is_main_rise else 1.0)
    pos = float(tech.get("pos_in_60d", 0.5))
    rsi = float(tech.get("rsi14", 50))
    if flags.get("dump"):
        prob -= 20.0
        detail["hits"].append("出货嫌疑-20")
    elif flags.get("volume_trap"):
        prob -= 10.0
        detail["hits"].append("放量滞涨-10")
    if pos > float(t.get("high_pos_hard", 0.85)):
        prob -= 8.0
        detail["hits"].append("高位-8")
    elif pos > float(t.get("high_pos_soft", 0.8)):
        prob -= 4.0
        detail["hits"].append("偏高-4")
    if rsi > float(t.get("rsi_overbought_severe", 90)):
        prob -= 8.0
        detail["hits"].append("严重超买-8")
    elif rsi > float(t.get("rsi_overbought_high", 85)):
        prob -= 5.0
        detail["hits"].append("超买-5")
    elif rsi > float(t.get("rsi_overbought", 80)):
        prob -= 2.0
        detail["hits"].append("超买-2")
    # 连续大涨不追高：概率大幅扣分，并在最终裁决中排除（除非候选池没有其他合格票）
    if detail.get("chase_risk"):
        cp = float(
            d.get(
                "consecutive_big_up_penalty_shrink"
                if market_shrink
                else "consecutive_big_up_penalty",
                12.0,
            )
        )
        cp = round(cp * _phase_mult, 1)
        prob -= cp
        detail["hits"].append(
            f"连续大涨追高-{cp}{'(弱市加重)' if is_weak else '(主升减轻)' if is_main_rise else '(缩量强化)' if market_shrink else ''}"
        )
    # 前日大涨次日兑现风险（软惩罚）：个股兑现 + 板块大涨兑现叠加扣分
    # 板块有持续消息利好发酵（realize_exempt_news 命中）时个股部分豁免，板块大涨风险仍提示
    # 大盘缩量时兑现/分歧惩罚加倍（存量博弈涨多的更容易被兑现砸盘）
    # 弱市进一步加重（熊市涨多次日更易被砸）、主升减轻（牛市趋势延续强）
    if detail.get("realize_risk"):
        rp = float(
            d.get(
                "realize_prob_penalty_shrink"
                if market_shrink
                else "realize_prob_penalty",
                5.0,
            )
        )
        rp = round(rp * _phase_mult, 1)
        prob -= rp
        detail["hits"].append(
            f"前日大涨兑现-{rp}{'(弱市加重)' if is_weak else '(主升减轻)' if is_main_rise else '(缩量强化)' if market_shrink else ''}"
        )
    if detail.get("same_day_surge_risk"):
        exempt = bool(stock.get("_same_day_surge_exempt"))
        if exempt:
            detail["same_day_surge_exempt"] = True
            detail["hits"].append("当日大涨但强势主升/持续消息豁免")
        else:
            sp = float(
                d.get(
                    "same_day_surge_penalty_shrink"
                    if market_shrink
                    else "same_day_surge_penalty",
                    6.0,
                )
            )
            sp = round(sp * _phase_mult, 1)
            prob -= sp
            detail["hits"].append(
                f"当日大涨兑现-{sp}{'(弱市加重)' if is_weak else '(主升减轻)' if is_main_rise else '(缩量强化)' if market_shrink else ''}"
            )
    if detail.get("sector_pump_risk"):
        sp = float(
            d.get(
                "sector_pump_prob_penalty_shrink"
                if market_shrink
                else "sector_pump_prob_penalty",
                3.0,
            )
        )
        sp = round(sp * _phase_mult, 1)
        prob -= sp
        detail["hits"].append(
            f"板块大涨兑现-{sp}{'(弱市分歧)' if is_weak else '(主升减轻)' if is_main_rise else '(缩量分歧)' if market_shrink else ''}"
        )
    if detail.get("momentum_realize_risk"):
        mp = float(
            d.get(
                "momentum_realize_penalty_shrink"
                if market_shrink
                else "momentum_realize_penalty",
                4.0,
            )
        )
        mp = round(mp * _phase_mult, 1)
        prob -= mp
        detail["hits"].append(
            f"累计涨幅过热兑现-{mp}{'(弱市加重)' if is_weak else '(主升减轻)' if is_main_rise else '(缩量强化)' if market_shrink else ''}"
        )
    if detail.get("negative_news_risk"):
        np = float(d.get("negative_news_penalty", 5.0))
        prob -= np
        detail["hits"].append(f"相关利空消息-{np}")
    # ---- 2026-08-22 溢价回测实证概率级风险项 ----
    # 1) 上升段(大盘20日线上) + 个股空头趋势 → 涨停股次日溢价率仅62.2%（牛市逆势反弹最弱，回测实证）
    market_above_ma20 = bool(stock.get("_market_above_ma20"))
    trend_t = str(tech.get("trend") or "")
    if market_above_ma20 and trend_t == "空头":
        uw = float(d.get("uptrend_weak_penalty", 3.0))
        prob -= uw
        detail["hits"].append(f"上升段空头趋势-{uw}(回测溢价率仅62%)")
    # 2) 低位涨停（20日位置<0.3）→ 溢价率仅86.7%
    if tech.get("pos_in_60d", 1) < float(t.get("low_pos20_max", 0.3)):
        lp = float(d.get("low_pos_prob_penalty", 2.0))
        prob -= lp
        detail["hits"].append(f"低位涨停-{lp}(溢价率仅87%)")
    # 3) 炸板下降段 → 概率扣分（熊市炸板=资金分歧无承接，溢价率93.1%幅度仅8.9%）
    if str(stock.get("tag") or "") == str(t.get("zhaban_tag", "zb")) or stock.get(
        "is_zhaban"
    ):
        if not market_above_ma20:
            zd = float(d.get("zhaban_down_prob_penalty", 2.0))
            prob -= zd
            detail["hits"].append(f"炸板(下降段)-{zd}(熊市炸板溢价弱)")
        else:
            zu = float(d.get("zhaban_up_prob_bonus", 1.5))
            prob += zu
            detail["hits"].append(f"炸板(上升段)+{zu}(分歧转一致续强)")
    # 缩量环境标记（供 LLM 解读：存量博弈，资金只做超跌补涨/高低切换）
    if market_shrink:
        detail["market_shrink"] = True
        detail["hits"].append("大盘缩量(存量博弈)")
    if shrink_both:
        detail["shrink_both"] = True
        detail["hits"].append("大盘+个股双缩量(存量博弈强化)")
    # 防御板块避险一日游风险（2026-08-21 用户补充，任何时候都扣分，软惩罚）
    # 大盘弱时避险资金涌入防御板块常一日游、次日低走；有持续催化/真实吸筹/尾盘做多迹象的豁免
    _def = defensive_risk_detail(stock, tech, cfg, news)
    if _def:
        if _def.get("exempt"):
            detail["defensive_exempt"] = True
            detail["hits"].append(
                f"防御板块但{_def.get('exempt_reason')}(豁免一日游扣分)"
            )
        else:
            prob -= float(d.get("defensive_penalty", 4.0))
            detail["defensive_risk"] = True
            detail["hits"].append(
                f"防御板块避险一日游-{d.get('defensive_penalty', 4.0)}"
            )
    # 板块资金护盘不涨（2026-08-21 用户补充）：板块主力净流入但板块指数涨不动 → 避险防守非进攻，持续性弱
    # 仅提示，不额外扣分（避免与防御板块扣分叠加过重），供 LLM 解读与 risk 提示
    if stock.get("_sector_flow_guard"):
        detail["sector_flow_guard"] = True
        detail["hits"].append("板块资金流入但板块涨不动(护盘迹象⚠)")
    # ---- 科技vs防御跷跷板切换（2026-08-21 用户补充，回测实证） ----
    # 回测：防御强科技弱（防御资金/涨幅>科技）→ 次日科技修复 +1.33%、防御不接力 -0.24%
    # 防御弱科技抗跌 → 次日科技 +0.62% 上涨率58%（资金从防御切向科技）
    _seesaw = stock.get("_seesaw") or {}
    _seesaw_mode = _seesaw.get("mode") or "neutral"
    if _seesaw_mode == "defense_strong":
        # 防御强科技弱 → 次日资金大概率回归科技：科技股加分，防御股额外一日游扣分
        if is_tech_stock(stock, cfg):
            _sb = float(d.get("seesaw_tech_recover_bonus", 1.0))
            prob += _sb
            detail["hits"].append(f"跷跷板切回科技+{_sb:.1f}(防御强科技弱次日修复)")
        elif is_defensive_stock(stock, cfg):
            _sf = float(d.get("seesaw_defense_fade_penalty", 1.5))
            prob -= _sf
            detail["hits"].append(f"跷跷板防御一日游-{_sf:.1f}(防御强次日不接力)")
    elif _seesaw_mode == "tech_strong" and is_tech_stock(stock, cfg):
        # 科技强防御弱：科技动量延续（回测：次日科技 +0.21%，动量弱延续，只提示不加分）
        detail["hits"].append("科技主线延续(防御不接力)")
    # ---- 2026-09-07 市场阶段自适应加分（牛熊规律不同） ----
    # 弱市中超跌多日反弹概率更高（资金从超跌修复中找机会），主升中超跌不需要额外加分（趋势已在向上）
    if (
        is_weak
        and flags.get("oversold")
        and float(tech.get("chg_5d", 0)) <= -float(t.get("oversold_multi_min", 4.0))
    ):
        prob += 1.5
        detail["hits"].append("弱市超跌修复+1.5(熊市跌多反弹概率更高)")
    # 主升期趋势延续加分（均线多头+站上20日线的票在牛市中更易延续）
    if (
        is_main_rise
        and tech.get("bull_align")
        and tech.get("above_ma20")
        and 0 < pct <= 6
    ):
        prob += 1.0
        detail["hits"].append("主升趋势延续+1.0(牛市多头排列延续性强)")
    # 市场阶段标记（供 LLM 解读和前端展示）
    detail["market_regime"] = market_regime
    if is_weak:
        detail["hits"].append("市场阶段:弱市(兑现加重×1.3,超跌修复加分)")
    elif is_main_rise:
        detail["hits"].append("市场阶段:主升(兑现减轻×0.5,趋势延续加分)")
    else:
        detail["hits"].append("市场阶段:震荡轮动(正常惩罚,板块轮动补涨)")
    prob = round(max(0.0, min(prob, 100.0)), 1)
    detail["components"] = {k: round(v, 2) for k, v in comp.items()}
    detail["raw_score"] = round(raw, 2)
    detail["base_prob"] = prob
    return prob, detail


# =====================================================================
# 六维评分（2026-08-24 用户重构要求：技术/筹码/资金/消息/情绪/板块）
# 规则引擎确定性计算六个维度的单项分值（每维 0-100，乘权重后进入总概率），
# AI 只做每维的文字解读。分值全部从行情/技术面/消息/板块数据确定性得出，相同数据→相同结果。
# =====================================================================
SIX_DIM_KEYS = ["tech", "chip", "fund", "news", "sentiment", "sector"]


def compute_six_dim(
    stock: dict, tech: dict, cfg: dict, news: list | None = None
) -> dict:
    """确定性计算六维评分。返回 {"tech": {score, hits}, "chip": {...}, ...}
    每维：score 0-100（越高越看多），hits 命中信号文案（供前端展示与 AI 解读）。
    stock 需含：pct / main_inflow / main_inflow_pct / turnover / vol_ratio / tail /
              _limit_up_count / _sector_chg5 / _sector_flow_guard / _market_vol_ratio /
              _market_shrink / _mktcap_bn / _pb / _seesaw / flags / score / hybk
    tech 需含：bull_align / above_ma20 / macd_* / kdj_* / chip_conc / above_chip_band /
              support / pos_in_60d / rsi14 / oversold / oversold_signals / chg_5d /
              consec_down_days / prev_pct / conn_boards / one_word / new_high60 /
              amp_today / trend / zt20_cnt / ma20 / ma5 / ma10
    """
    cfg.get("weights") or {}
    t = cfg.get("thresholds") or {}
    cfg.get("decision") or {}
    stock.get("flags") or {}
    tech = tech or {}
    out: dict = {}

    def _dim(key: str, score: float, hits: list):
        out[key] = {"score": round(max(0.0, min(score, 100.0)), 1), "hits": hits[:6]}

    # ---- 1) 技术面 tech（均线/MACD/KDJ/量价/位置/超跌，满分约 100） ----
    tech_score = 0.0
    th: list = []
    tech_score += 18 if tech.get("bull_align") else 0
    th.append("均线多头") if tech.get("bull_align") else None
    tech_score += 12 if tech.get("above_ma20") else 0
    th.append("站上20日线") if tech.get("above_ma20") else None
    tech_score += 14 if tech.get("macd_gold_cross") else 0
    th.append("MACD金叉") if tech.get("macd_gold_cross") else None
    tech_score += 8 if tech.get("macd_above_zero") else 0
    th.append("MACD零上") if tech.get("macd_above_zero") else None
    tech_score += 8 if tech.get("macd_hist_expand") else 0
    th.append("红柱放大") if tech.get("macd_hist_expand") else None
    tech_score += 8 if tech.get("kdj_gold_cross") else 0
    th.append("KDJ金叉") if tech.get("kdj_gold_cross") else None
    tech_score += 8 if tech.get("kdj_oversold") else 0
    th.append("KDJ超卖") if tech.get("kdj_oversold") else None
    vol_ratio = _num(stock.get("vol_ratio"))
    if (
        float(t.get("vol_ratio_min", 1.2))
        <= vol_ratio
        <= float(t.get("vol_ratio_max", 2.5))
    ):
        tech_score += 10
        th.append("温和放量")
    pos60 = float(tech.get("pos_in_60d", 0.5))
    rsi = float(tech.get("rsi14", 50))
    if pos60 > float(t.get("high_pos_hard", 0.85)):
        tech_score -= 16
        th.append("60日高位-16")
    elif pos60 > float(t.get("high_pos_soft", 0.8)):
        tech_score -= 8
        th.append("偏高-8")
    if rsi > float(t.get("rsi_overbought_severe", 90)):
        tech_score -= 14
        th.append("严重超买-14")
    elif rsi > float(t.get("rsi_overbought_high", 85)):
        tech_score -= 8
        th.append("超买-8")
    elif rsi > float(t.get("rsi_overbought", 80)):
        tech_score -= 4
        th.append("超买-4")
    if tech.get("oversold"):
        tech_score += 6
        th.append("超跌")
    chg5 = float(tech.get("chg_5d", 0))
    consec = int(tech.get("consec_down_days", 0))
    if (
        tech.get("oversold")
        and chg5 <= -float(t.get("oversold_multi_min", 4.0))
        and consec >= int(t.get("oversold_consec_days", 2))
    ):
        tech_score += 8
        th.append("超跌多日(反弹预期)")
    if int(tech.get("consec_small_up_days", 0)) >= int(
        t.get("consec_small_up_days", 2)
    ) and chg5 <= float(t.get("consec_small_up_chg5_max", 8.0)):
        tech_score += 6
        th.append("连续小涨(温和启动)")
    if (
        tech.get("pullback_recover")
        and tech.get("bull_align")
        and tech.get("above_ma20")
    ):
        tech_score += 10
        th.append("上升趋势回踩后转强")
    if int(tech.get("consec_big_up_days", 0)) >= int(
        t.get("consec_big_up_days", 2)
    ) and chg5 >= float(t.get("consec_big_up_chg5", 8.0)):
        tech_score -= 18
        th.append("连续大涨追高风险-18")
    # 前日大涨兑现风险（技术维度提示）
    if float(tech.get("prev_pct", 0)) >= float(
        t.get("prev_pct_hot", 7.0)
    ) and chg5 >= float(t.get("chg5_hot", 12.0)):
        tech_score -= 10
        th.append("前日大涨兑现风险-10")
    _dim("tech", tech_score, th)

    # ---- 2) 筹码 chip（筹码集中/突破密集区/支撑上方/缩量锁筹/高PB市值） ----
    chip_score = 50.0
    ch: list = []
    if tech.get("chip_conc", 0) >= float(t.get("chip_conc_threshold", 0.6)):
        chip_score += 18
        ch.append(f"筹码集中度{tech.get('chip_conc', 0):.0%}")
    if tech.get("above_chip_band"):
        chip_score += 15
        ch.append("突破密集成交区")
    last = _num(tech.get("last"))
    support = _num(tech.get("support"))
    if last and support and last > support:
        chip_score += 8
        ch.append("支撑上方")
    if tech.get("one_word") or (
        float(tech.get("amp_today", 99)) < float(t.get("one_word_amp", 3.0))
        and pos60 > 0.8
    ):
        chip_score += 12
        ch.append("一字/T字板(缩量锁筹)")
    if tech.get("new_high60"):
        chip_score += 10
        ch.append("60日新高")
    mktcap = _num(stock.get("_mktcap_bn"))
    if mktcap >= float(t.get("highcap_min", 80.0)):
        chip_score += 5
        ch.append(f"大市值{mktcap:.0f}亿(承接稳)")
    pb = _num(stock.get("_pb"))
    if pb >= float(t.get("highpb_min", 6.0)):
        chip_score += 5
        ch.append(f"高PB{pb:.1f}(成长筹码)")
    if tech.get("pos_in_60d", 1) < float(t.get("low_pos20_max", 0.3)):
        chip_score -= 8
        ch.append("低位(筹码松散)-8")
    if int(tech.get("zt20_cnt", 0) or 0) >= int(t.get("zt20_max", 5)):
        chip_score -= 6
        ch.append(f"近20日{tech.get('zt20_cnt')}次涨停(兑现压力)-6")
    _dim("chip", chip_score, ch)

    # ---- 3) 资金 fund（主力净流入/占比/强度/尾盘吸筹/诱多/护盘） ----
    fund_score = 50.0
    fh: list = []
    inflow = _num(stock.get("main_inflow"))
    inflow_pct = _num(stock.get("main_inflow_pct"))
    if inflow > 0:
        fund_score += 15
        fh.append(f"主力净流入{inflow / 1e4:.0f}万")
    if inflow_pct >= float(t.get("inflow_pct_strong", 3.0)):
        fund_score += 12
        fh.append(f"主力净占比{inflow_pct:.1f}%")
    if inflow_pct >= 7.5 or inflow >= 5e7:
        fund_score += 10
        fh.append("资金强势")
    if (
        inflow < 0
        and _num(stock.get("pct")) > 3
        and vol_ratio > float(t.get("vol_ratio_max", 2.5))
    ):
        fund_score -= 18
        fh.append("放量滞涨(出货嫌疑)-18")
    if _num(stock.get("pct")) < -3 and vol_ratio > 2 and inflow < 0:
        fund_score -= 25
        fh.append("放量下跌(资金出逃)-25")
    tail = stock.get("tail") or {}
    if tail and not tail.get("error"):
        tail_chg = _num(tail.get("tail_chg"))
        last5 = _num(tail.get("last5_chg"))
        tail_vol = _num(tail.get("tail_vol_ratio"))
        if tail_chg > 0.1 and tail_chg < 1.5 and last5 < 2.5 and tail_vol > 0.15:
            fund_score += 12
            fh.append("尾盘温和推升(吸筹)")
        if last5 >= 4:
            fund_score -= 10
            fh.append("尾盘暴力拉升(诱多)-10")
    if stock.get("_sector_flow_guard"):
        fund_score -= 6
        fh.append("板块资金护盘不涨-6")
    _dim("fund", fund_score, fh)

    # ---- 4) 消息 news（快讯命中/生命周期） ----
    news_score = 40.0
    nh: list = []
    news_hits = _match_news_hits(stock, news or [], cfg)
    if news_hits > 0:
        step = float(t.get("news_bonus_step", 2.5))
        news_score += min(news_hits * 12, 45)
        nh.append(f"消息快讯命中{int(news_hits / step)}条(新发酵)")
    else:
        nh.append("无直接消息催化")
    # 消息生命周期：命中条数多=持续发酵；命中 1 条=新发酵
    if news_hits >= float(t.get("realize_exempt_news", 1)) * 2:
        nh.append("持续发酵中")
    # 前日大涨但消息豁免兑现
    prev_pct = float(tech.get("prev_pct", 0))
    if (
        prev_pct >= float(t.get("prev_pct_hot", 7.0))
        and chg5 >= float(t.get("chg5_hot", 12.0))
        and news_hits >= float(t.get("realize_exempt_news", 1))
    ):
        news_score += 12
        nh.append("前日大涨但消息发酵(豁免兑现)")
    _dim("news", news_score, nh)

    # ---- 5) 情绪 sentiment（大盘涨停家数/连板高度/个股人气） ----
    sent_score = 50.0
    sh: list = []
    limit_up_count = _num(stock.get("_limit_up_count"))
    if limit_up_count >= float(t.get("limit_up_sentiment_high", 60)):
        sent_score += 25
        sh.append(f"涨停{int(limit_up_count)}家(情绪高涨)")
    elif limit_up_count >= float(t.get("limit_up_sentiment_low", 20)):
        ratio = (limit_up_count - float(t.get("limit_up_sentiment_low", 20))) / (
            float(t.get("limit_up_sentiment_high", 60))
            - float(t.get("limit_up_sentiment_low", 20))
        )
        sent_score += int(ratio * 20)
        sh.append(f"涨停{int(limit_up_count)}家(情绪回暖)")
    else:
        sent_score -= 12
        sh.append(f"涨停仅{int(limit_up_count)}家(情绪冰点)-12")
    conn = int(tech.get("conn_boards", 0) or 0)
    if conn >= int(t.get("conn_boards_high", 4)):
        sent_score += 15
        sh.append(f"{conn}连板(人气王)")
    elif conn >= int(t.get("conn_boards_min", 2)):
        sent_score += 10
        sh.append(f"{conn}连板(高人气)")
    pct = _num(stock.get("pct"))
    if 3.0 <= pct <= 9.0:
        sent_score += 8
        sh.append("涨幅健康强势")
    if pct >= 9.0:
        sent_score += 5
        sh.append("接近涨停(人气高)")
    _dim("sentiment", sent_score, sh)

    # ---- 6) 板块 sector（板块涨跌/轮动/科技防御跷跷板/业绩支撑错杀） ----
    sec_score = 50.0
    sh2: list = []
    sector_confirmation = stock.get("_sector_confirmation") or {}
    if sector_confirmation.get("available"):
        if sector_confirmation.get("confirmed"):
            sec_score += 15
            sh2.append(
                f"板块确认充分(前5强{sector_confirmation.get('top5_avg_pct'):.1f}%/涨停{sector_confirmation.get('limit_up_count')}家/资金同步)"
            )
        else:
            sec_score -= 8
            sh2.append("板块确认不足(核心股/涨停/资金未同步)")
    sector_chg5 = _num(stock.get("_sector_chg5"))
    str(stock.get("hybk") or "")
    if sector_chg5 <= float(t.get("sector_oversold_min", -4.0)):
        sec_score += 15
        sh2.append(f"板块近5日跌{sector_chg5:.1f}%(补涨预期)")
    if sector_chg5 >= float(t.get("sector_chg5_hot", 8.0)):
        sec_score -= 12
        sh2.append(f"板块近5日涨{sector_chg5:.1f}%(兑现风险)-12")
    if is_fundamental_stock(stock, cfg) and sector_chg5 <= float(
        t.get("sector_oversold_min", -4.0)
    ):
        sec_score += 10
        sh2.append("业绩支撑板块超跌(错杀修复)")
    if is_tech_stock(stock, cfg):
        sec_score += 8
        sh2.append("科技成长板块(溢价率高)")
    # 科技vs防御跷跷板
    seesaw = stock.get("_seesaw") or {}
    seesaw_mode = seesaw.get("mode") or "neutral"
    if seesaw_mode == "defense_strong":
        if is_tech_stock(stock, cfg):
            sec_score += 10
            sh2.append("跷跷板切回科技(防御强次日修复)")
        elif is_defensive_stock(stock, cfg):
            sec_score -= 10
            sh2.append("防御走强一日游(次日资金回归科技)-10")
    elif seesaw_mode == "tech_strong" and is_tech_stock(stock, cfg):
        sh2.append("科技主线延续(勿追高)")
    # 防御板块一日游
    if is_defensive_stock(stock, cfg):
        _def = defensive_risk_detail(stock, tech, cfg, news)
        if _def and not _def.get("exempt"):
            sec_score -= 8
            sh2.append("防御板块避险一日游风险-8")
    # 缩量板块轮动
    market_shrink = bool(stock.get("_market_shrink"))
    if market_shrink:
        sh2.append("大盘缩量(存量博弈·轮动加剧)")
    _dim("sector", sec_score, sh2)

    required = {
        "tech": bool(tech) and not tech.get("error") and "ma20" in tech,
        "chip": "chip_conc" in tech and "support" in tech,
        "fund": stock.get("main_inflow") is not None
        and stock.get("main_inflow_pct") is not None,
        "news": news is not None,
        "sentiment": stock.get("_limit_up_count") is not None,
        "sector": bool((stock.get("_sector_confirmation") or {}).get("available")),
    }
    for key, available in required.items():
        if not available:
            out[key] = {"score": None, "hits": [], "data_insufficient": True}
    names = {
        "tech": "技术",
        "chip": "筹码",
        "fund": "资金",
        "news": "消息",
        "sentiment": "情绪",
        "sector": "板块",
    }
    for key, dim in out.items():
        if dim["score"] is None:
            dim["reason"] = names[key] + "数据不足，仅此维不计分，不阻断推荐"
        else:
            dim["reason"] = (
                names[key]
                + str(dim["score"])
                + "分："
                + ("；".join(dim["hits"]) or "已检索数据未命中加分信号")
            )
        if key in ("tech", "chip"):
            dim.update(
                source=tech.get("source") or "通达信日K推导（筹码为量价分布近似）",
                source_time=tech.get("source_time"),
            )
        elif key == "fund":
            dim.update(
                source=(stock.get("fund_evidence") or {}).get("source"),
                source_time=(stock.get("fund_evidence") or {}).get("source_time"),
            )
        elif key == "news":
            dim.update(
                source="东财/新浪实际新闻池",
                source_time=max(
                    (
                        str(x.get("time") or x.get("datetime") or x.get("date") or "")
                        for x in news or []
                    ),
                    default=None,
                ),
            )
        elif key == "sentiment":
            dim.update(
                source=stock.get("_limit_source") or "东财当前涨停池",
                source_time=stock.get("_limit_source_time")
                or stock.get("analysis_date"),
            )
        else:
            dim.update(
                source="所选行业实际成员行情强度（近似）",
                source_time=stock.get("analysis_date"),
            )
    return out


def _build_sector_confirmation(members: list, selected_names: list, cfg: dict) -> dict:
    """只基于已通过板块语义校验的成员，计算板块前5强、涨停数、核心表现和资金同步。"""
    t = cfg.get("thresholds") or {}
    result = {}
    for selected in [str(x).strip() for x in (selected_names or []) if str(x).strip()]:
        rows = [m for m in members if selected in (m.get("selected_sectors") or [])]
        if not rows:
            rows = [m for m in members if selected in str(m.get("industry") or "")]
        ranked = sorted(
            rows, key=lambda m: (-_num(m.get("pct")), str(m.get("code") or ""))
        )
        top5 = ranked[:5]
        pcts = [_num(m.get("pct")) for m in top5]
        top5_avg = round(sum(pcts) / len(pcts), 2) if pcts else None
        limitups = sum(
            1
            for m in rows
            if m.get("is_limit_up")
            or _num(m.get("pct"))
            >= _limit_pct(str(m.get("code") or ""), str(m.get("name") or ""))
        )
        sync_values = [
            _num(m.get("main_inflow")) > 0
            for m in top5
            if m.get("main_inflow") is not None
        ]
        sync = round(sum(sync_values) / len(sync_values), 2) if sync_values else None
        available = len(top5) >= 3
        confirmed = bool(
            available
            and top5_avg is not None
            and top5_avg >= float(t.get("sector_confirm_top5_min_pct", 1.0))
            and limitups >= int(t.get("sector_confirm_limitup_min", 1))
            and sync is not None
            and sync >= float(t.get("sector_confirm_fund_sync_min", 0.5))
        )
        result[selected] = {
            "available": available,
            "member_count": len(rows),
            "top5_avg_pct": top5_avg,
            "core_avg_pct": top5_avg,
            "limit_up_count": limitups,
            "fund_sync_ratio": sync,
            "confirmed": confirmed,
        }
    return result


def fetch_stock_fund(code, quote_amount, quote_time, force=False):
    try:
        from datasource import get_router

        router = get_router()
        values = router.get("fund_batch", {"codes": [code]}) if router else {}
        if code in values:
            return values[code]
    except Exception:
        pass
    return _fetch_stock_fund_em(code, quote_amount, quote_time, force)


def _tdx_funds(members):
    try:
        from datasource import get_router

        router = get_router()
        if not router:
            return
        values = router.get(
            "fund_batch",
            {
                "codes": [
                    m["code"]
                    for m in members
                    if str(m["code"]).startswith(("0", "3", "6"))
                ]
            },
        )
        for m in members:
            f = values.get(m["code"])
            if f:
                m.update(
                    main_inflow=f["net"], main_inflow_pct=f["ratio"], fund_evidence=f
                )
    except Exception:
        pass


def _fetch_stock_fund_em(code, quote_amount, quote_time, force=False):
    """Dated EM daily main-flow; ratio uses same-date Tencent turnover, explicitly derived."""
    if not isinstance(quote_amount, (int, float)) or quote_amount <= 0:
        return None
    secid = ("1." if code.startswith(("6", "9", "5")) else "0.") + code
    url = (
        "https://push2.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=3&klt=101&secid="
        + secid
        + "&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56"
    )
    try:
        payload = json.loads(http_get(url, force=force)).get("data") or {}
        target = _minute_date(str(quote_time or "")[:8])
        rows = [str(row).split(",") for row in payload.get("klines") or []]
        row = next((r for r in reversed(rows) if len(r) >= 6 and r[0] == target), None)
        if not row:
            return None
        net = float(row[1])
        if not __import__("math").isfinite(net):
            return None
        return {
            "net": net,
            "ratio": round(net / quote_amount * 100, 4),
            "source": "东财个股日资金流/通达信同日成交额（净占比计算）",
            "source_time": row[0],
            "quote_source_time": quote_time,
            "ratio_method": "当日主力净额÷同日报价成交额×100",
            "url": url,
        }
    except Exception:
        return None


def analyze_pool(
    sector_names: list,
    force: bool = False,
    max_workers: int = 10,
    top_n: int | None = None,
    min_score: int | None = None,
):
    """全量分析选中板块所有成分股 → 规则引擎预筛 shortlist。
    返回：sectors / total(已剔涨停) / bj_excluded / kline_missing / analyzed /
         members(全量明细摘要) / shortlist(预筛通过，含完整 tech+tail) / elapsed_ms。
    覆盖范围：板块全成分（东财 fs=b:<BK> 分页拉全），剔除涨停（买不到）与北交所（K线不支持）。
    top_n / min_score 缺省时从规则引擎配置读取（自动复盘一键应用后立即生效）。"""
    if not sector_names:
        return {
            "decision_picks": [],
            "shortlist": [],
            "members": [],
            "total": 0,
            "analyzed": 0,
            "shortlist_count": 0,
            "data_insufficient": True,
            "reason": "未选择行业",
        }
    catalog = fetch_ths_industries(force)
    verified_names = {n["name"] for n in catalog.get("nodes", [])}
    if catalog.get("data_insufficient") or any(
        n not in verified_names for n in sector_names
    ):
        return {
            "decision_picks": [],
            "shortlist": [],
            "members": [],
            "total": 0,
            "analyzed": 0,
            "shortlist_count": 0,
            "data_insufficient": True,
            "reason": "同花顺行业范围数据不足，不执行跨板块分析",
        }
    _cfg = load_rules_config()
    top_n = top_n if top_n is not None else int(_cfg["thresholds"]["top_n"])
    min_score = (
        min_score if min_score is not None else int(_cfg["thresholds"]["min_score"])
    )
    t0 = time.time()
    # 消息面与大盘涨停家数（确定性裁决的消息加成/情绪加成输入）
    try:
        news_rows = (
            fetch_em_fast_news(force=force, limit=80, days=2)
            + fetch_overnight_news(force=force, limit=80)
            + fetch_sina_roll_news(force=force, limit=80, days=2)
        )
        news_all = [
            _enrich_news_item(x)
            for x in news_rows
            if isinstance(x, dict) and x.get("title") and not x.get("error")
        ] or None
    except Exception:
        news_all = None
    try:
        _mk = fetch_market_temp(force=force)
        limit_up_count = _mk.get("limit_up_count")
        # 大盘缩量指标（2026-08-21 用户补充：行情不好=市场缩量=存量博弈）：
        # 上证指数当日成交量 / 前20日均量，< market_vol_shrink(0.85) 判定为缩量
        market_vol_ratio = None
        market_above_ma20 = False
        try:
            _sh = fetch_kline_raw("sh000001", days=30)
            if len(_sh) >= 21:
                _vols = [k["volume"] for k in _sh]
                _ma20v = sum(_vols[-21:-1]) / 20 if len(_vols) >= 21 else 0
                if _ma20v > 0:
                    market_vol_ratio = round(_vols[-1] / _ma20v, 3)
                # 大盘20日线位置（2026-08-22 溢价回测：上升段多头趋势涨停溢价率99.9% vs 空头62.2%；
                # 上升段炸板99.3%强、下降段93.1%弱 → 用上证指数收盘 vs 20日均线判定上升/下降环境）
                _closes = [k["close"] for k in _sh]
                _ma20c = sum(_closes[-20:]) / 20 if len(_closes) >= 20 else 0
                market_above_ma20 = _closes[-1] > _ma20c if _ma20c > 0 else False
        except Exception:
            market_vol_ratio = None
            market_above_ma20 = False
    except Exception:
        _mk = {}
        limit_up_count = None
        market_vol_ratio = None
        market_above_ma20 = False
    # 大盘缩量判定（2026-08-24 供六维评分 sector 维度使用）
    market_shrink = market_vol_ratio is not None and 0 < market_vol_ratio < float(
        (_cfg.get("thresholds") or {}).get("market_vol_shrink", 0.85)
    )
    # 强势主升例外：大盘趋势向上、成交量明显放大、涨停情绪高，且至少两大指数连续多日上涨。
    _midx = (_mk.get("indexes") or []) if isinstance(_mk, dict) else []
    _t = _cfg.get("thresholds") or {}
    _main_rise_count = sum(
        1
        for i in _midx
        if i.get("bull_align")
        and i.get("above_ma20")
        and float(i.get("chg_5d") or 0) > 0
    )
    _main_rise_consec = sum(
        1
        for i in _midx
        if int(i.get("consec_up_days") or 0)
        >= int(_t.get("market_main_rise_consec_up_days_min", 3))
    )
    main_rise_mode = bool(
        str(_mk.get("index_trend")) == "向上"
        and limit_up_count is not None
        and limit_up_count >= float(_t.get("market_main_rise_limit_up_min", 60))
        and market_vol_ratio is not None
        and market_vol_ratio >= float(_t.get("market_main_rise_vol_ratio_min", 1.10))
        and _main_rise_count >= int(_t.get("market_main_rise_index_count_min", 2))
        and _main_rise_consec >= int(_t.get("market_main_rise_consec_up_days_min", 3))
    )
    # ---- 2026-09-07 三阶段市场判定（用户确认：主升/震荡轮动/弱市分策略选股） ----
    # 阶段一 main_rise：复用上方 main_rise_mode 判定（已实现）
    # 阶段三 weak：index_trend=向下 或（涨停<weak_limit_up_max 且 连板<weak_max_boards）
    # 阶段二 rotation：非主升非弱市（中间地带）
    _weak_limit = float(_t.get("weak_limit_up_max", 30))
    _weak_boards = int(_t.get("weak_max_boards", 3))
    _max_boards_val = int(_mk.get("max_boards") or 0) if isinstance(_mk, dict) else 0
    is_weak = bool(
        str(_mk.get("index_trend")) == "向下"
        or (
            limit_up_count is not None
            and limit_up_count < _weak_limit
            and _max_boards_val < _weak_boards
        )
    )
    if not _midx and limit_up_count is None and market_vol_ratio is None:
        market_regime = "unknown"
        regime_desc = "市场阶段数据不足，仅按已有个股规则排序，仓位保守"
    elif main_rise_mode:
        market_regime = "main_rise"
        regime_desc = "主升期：大盘趋势向上+成交量放大+涨停情绪高+多指数连续上涨，龙头热门优先，当日大涨可豁免"
    elif is_weak:
        market_regime = "weak"
        regime_desc = f"弱市期：趋势{_mk.get('index_trend')}+涨停{limit_up_count if limit_up_count is not None else '—'}家+连板{_max_boards_val}，建议轻仓≤30%"
    else:
        market_regime = "rotation"
        regime_desc = f"震荡轮动期：趋势{_mk.get('index_trend')}+涨停{limit_up_count if limit_up_count is not None else '—'}家+量比{format(market_vol_ratio, '.2f') if market_vol_ratio is not None else '—'}，板块轮动补涨"

    # ---- 科技vs防御跷跷板信号（2026-08-21 用户补充，回测实证） ----
    # 用板块资金流比较科技 vs 防御当日强弱：防御主力净流入>科技（防御强科技弱）→
    # 次日资金大概率回归科技（回测：次日科技+1.33%），防御一日游（次日不接力 -0.24%）
    seesaw = {}  # {mode: 'tech_strong'|'defense_strong'|'neutral', tech_inflow, defense_inflow, desc}
    try:
        sector_flow_all = fetch_sector_flow(force=force) or []
    except Exception:
        sector_flow_all = []
    try:
        _sf_all = sector_flow_all
        _tech_words = tuple(_cfg["thresholds"].get("tech_sector_words") or [])
        _def_words = tuple(_cfg["thresholds"].get("defensive_sector_words") or [])
        tech_inflow = 0.0
        def_inflow = 0.0
        tech_pct = []
        def_pct = []
        for _sf in _sf_all:
            _bn = str(_sf.get("name") or "")
            _in = float(_sf.get("main_inflow") or 0)
            _pc = float(_sf.get("pct_change") or 0)
            if any(w and w in _bn for w in _tech_words):
                tech_inflow += _in
                tech_pct.append(_pc)
            elif any(w and w in _bn for w in _def_words):
                def_inflow += _in
                def_pct.append(_pc)
        tech_avg_pct = sum(tech_pct) / len(tech_pct) if tech_pct else 0.0
        def_avg_pct = sum(def_pct) / len(def_pct) if def_pct else 0.0
        seesaw["tech_inflow"] = round(tech_inflow / 1e8, 2)  # 亿元
        seesaw["defense_inflow"] = round(def_inflow / 1e8, 2)
        seesaw["tech_avg_pct"] = round(tech_avg_pct, 2)
        seesaw["defense_avg_pct"] = round(def_avg_pct, 2)
        if def_inflow > tech_inflow and def_avg_pct > tech_avg_pct:
            seesaw["mode"] = "defense_strong"  # 防御强科技弱 → 次日科技修复
            seesaw["desc"] = (
                f"防御资金({def_inflow / 1e8:.1f}亿)>科技({tech_inflow / 1e8:.1f}亿)且防御涨({def_avg_pct:.1f}%)>科技({tech_avg_pct:.1f}%)，跷跷板切回科技概率大"
            )
        elif tech_inflow > def_inflow and tech_avg_pct > def_avg_pct:
            seesaw["mode"] = "tech_strong"  # 科技强防御弱 → 科技动量延续（防御不接力）
            seesaw["desc"] = (
                f"科技资金({tech_inflow / 1e8:.1f}亿)>防御({def_inflow / 1e8:.1f}亿)且科技涨({tech_avg_pct:.1f}%)>防御({def_avg_pct:.1f}%)，科技主线延续"
            )
        else:
            seesaw["mode"] = "neutral"
            seesaw["desc"] = (
                f"科技资金{tech_inflow / 1e8:.1f}亿 vs 防御{def_inflow / 1e8:.1f}亿，无明显跷跷板"
            )
    except Exception:
        seesaw = {"mode": "neutral", "desc": "板块资金流不可用"}
    # 严格板块范围：没有选择板块时不分析、不回退全市场，直接返回空候选池。
    # 这样可以保证未选板块（例如汽车零部件）不会因全市场兜底混入推荐。
    market_wide = not sector_names
    if market_wide:
        sectors = []
        members = []
        total = 0
        sector_mismatch_excluded = 0
        sector_confirmation_map = {}
        _diag = {"market_wide": False, "source": "未选择板块：不执行全市场分析"}
    else:
        out = fetch_sector_members_by_names(sector_names, force)
        if out.get("data_insufficient"):
            return {
                "decision_picks": [],
                "shortlist": [],
                "members": [],
                "total": 0,
                "analyzed": 0,
                "shortlist_count": 0,
                "data_insufficient": True,
                "reason": out.get("reason") or "行业成分数据不足",
            }
        sectors = out.get("sectors") or []
        members = out.get("members") or []
        if not _mk.get("analysis_date"):
            dates = [_minute_date(str(m.get("time") or "")[:8]) for m in members]
            _mk["analysis_date"] = max((d for d in dates if d), default=None)
        same_day_members = [
            m
            for m in members
            if _minute_date(str(m.get("time") or "")[:8]) == _mk.get("analysis_date")
        ]
        out["quote_date_excluded"] = len(members) - len(same_day_members)
        members = same_day_members
        # 二次语义校验：概念板块接口返回的股票，行业归属必须能与所选板块解释匹配。
        # 无法确认归属直接排除，不猜测、不跨板块补足。
        # 2026-10-07 修正：新浪备用源本身按「行业板块」组织，成分股不携带 industry 字段，
        # 此时按空行业校验会把全量成分股误杀导致候选池为空；对备用源跳过该校验。
        before_sector_check = len(members)
        _from_sina_alt = bool(members) and all(
            m.get("source") == "sina" for m in members
        )
        if _from_sina_alt:
            sector_mismatch_excluded = 0
        else:
            members = [
                m
                for m in members
                if set(m.get("selected_sectors") or []).intersection(sector_names)
            ]
            sector_mismatch_excluded = before_sector_check - len(members)
        total = len(members)
        _tdx_funds(members)
        sector_confirmation_map = _build_sector_confirmation(
            members, sector_names, _cfg
        )
        # 板块匹配失败诊断：匹配不到时不扩展到其他板块。
        if not sectors and sector_names:
            _diag = {
                "warning": f"板块匹配失败: {sector_names}，未执行跨板块补充",
                "matched_sectors": sectors,
            }
        else:
            _diag = {}

    # 沿用既有候选范围：本期换行情源，不改变北交所排除规则
    def _is_bj(c):
        return bool(re.match(r"^(92|8|43|83|87)", c))

    bj_excluded = sum(1 for m in members if _is_bj(str(m.get("code") or "")))
    pool = [m for m in members if not _is_bj(str(m.get("code") or ""))]
    # ST/*ST 硬排除：不能仅依赖涨停阈值，否则非涨停 ST 仍会进入候选。
    _exclude_st = True  # 策略最高优先级硬约束，配置不能关闭
    st_excluded = sum(
        1 for m in pool if _exclude_st and is_st_stock(m.get("code"), m.get("name"))
    )
    if _exclude_st:
        pool = [m for m in pool if not is_st_stock(m.get("code"), m.get("name"))]
    # 2026-08-25 统一清洗数值字段：凌晨未开盘时东财 clist 可能返回 '-' 占位符（线上实测
    # 'could not convert string to float: -'），全部归一化为 0，防下游 float() 崩溃。
    _NUM_KEYS = (
        "pct",
        "last",
        "turnover",
        "vol_ratio",
        "main_inflow",
        "main_inflow_pct",
        "mktcap_bn",
        "pb",
    )
    pool = [
        dict(m, **{k: _num(m.get(k)) for k in _NUM_KEYS if k in m and m[k] is not None})
        for m in pool
    ]
    # 涨停二次确认（2026-08-22 用户要求：推荐不得含当日涨停，涨停买不到）
    # 成分股接口已用 _limit_pct 剔除；此处用 member.pct 再兜底一遍（含 ST/北交所），防数据源漏网
    pool = [
        m
        for m in pool
        if float(m.get("pct") or 0)
        < _limit_pct(str(m.get("code") or ""), str(m.get("name") or ""))
    ]
    limit_up_excluded2 = len(members) - len(pool) - bj_excluded

    # 并发拉全量技术面（K线计算：均线/MACD/KDJ/量比/换手/筹码/支撑压力/超跌）
    codes = [str(m.get("code")) for m in pool]
    daily = _batch_daily(codes, force)
    tech_results: dict = {}

    def _pull(code):
        try:
            return code, fetch_kline_analysis(
                code, force=force, bars=daily.get(code, [])
            )
        except Exception:
            return code, None

    with ThreadPoolExecutor(max_workers=max_workers) as ex:
        for code, tech in ex.map(_pull, codes):
            if tech and not tech.get("error"):
                tech_results[code] = tech
    kline_missing = len(codes) - len(tech_results)
    analyzed = len(tech_results)
    if codes and not analyzed:
        return {
            "decision_picks": [], "shortlist": [], "members": [],
            "total": total, "analyzed": 0, "shortlist_count": 0,
            "kline_missing": kline_missing, "data_insufficient": True,
            "reason": "候选股票日K全部缺失，无法完成推荐，请检查行情连接后重试",
            "elapsed_ms": round((time.time() - t0) * 1000),
        }

    # 板块近5日累计涨幅（2026-08-21 用户补充：大涨板块行情不好时次日易兑现 / 跌多板块次日补涨）
    # 用已拉取成分股 chg_5d 的中位数近似板块涨幅（中位数抗权重股/上涨股稀释，比均值更贴合“板块整体”）；
    # 不足 5 只时 None（不判断）。均值也保留供展示。
    # 2026-08-25：全市场模式（未选板块）时用全部候选的 chg_5d 中位数代表市场整体近5日涨跌氛围。
    sector_chg5s = [float(t.get("chg_5d") or 0) for t in tech_results.values()]
    if len(sector_chg5s) >= 5:
        _sorted = sorted(sector_chg5s)
        _n = len(_sorted)
        sector_chg5_med = (
            round(_sorted[_n // 2], 2)
            if _n % 2 == 1
            else round((_sorted[_n // 2 - 1] + _sorted[_n // 2]) / 2, 2)
        )
        sector_chg5_mean = round(sum(sector_chg5s) / _n, 2)
    else:
        sector_chg5_med = None
        sector_chg5_mean = None

    # 板块资金持续性证据（2026-08-21 用户补充：防御板块/避险资金一日游，次日可能直接低走）
    # 用已有板块资金流数据（sector-flow）识别：板块主力净流入但指数涨幅很小 = 护盘不涨 = 避险资金迹象
    # （资金进了防御板块但板块指数不动，说明是防守不是进攻，次日持续性弱）
    sector_flow_map: dict = {}
    try:
        for sf in sector_flow_all:
            if sf.get("code"):
                sector_flow_map[sf.get("name", "")] = sf
    except Exception:
        sector_flow_map = {}
    _def_flow_th = float(_cfg["thresholds"].get("defensive_flow_inflow_min", 1.0e8))
    _def_flow_pct = float(_cfg["thresholds"].get("defensive_flow_pct_max", 0.6))
    defensive_flow_sectors: set = set()
    for _bn, _sf in sector_flow_map.items():
        try:
            _in = float(_sf.get("main_inflow") or 0)
            _pct = float(_sf.get("pct_change") or 0)
        except (TypeError, ValueError):
            continue
        if _in >= _def_flow_th and abs(_pct) <= _def_flow_pct:
            defensive_flow_sectors.add(_bn)

    # 规则引擎评分
    scored = []
    for m in pool:
        code = str(m.get("code"))
        tech = tech_results.get(code)
        if not tech:
            continue
        score, reasons, flags = _score_stock(m, tech, _cfg)
        scored.append(
            {
                "member": m,
                "tech": tech,
                "score": score,
                "reasons": reasons,
                "flags": flags,
            }
        )
    scored.sort(key=lambda x: (-x["score"], str(x["member"].get("code") or "")))

    # 预筛：score>=min_score 且无出货嫌疑；高位股降权（可能靠消息面翻盘，保留给 LLM 判断）
    shortlist_src = [
        s for s in scored if s["score"] >= min_score and not s["flags"]["dump"]
    ]
    # 超跌股单独保底：score>=oversold_min_score 且超跌信号>=oversold_signals_min 且非高位 → 也进入（超跌+缩量企稳=次日高开经典组合）
    oversold_backup = [
        s
        for s in scored
        if s["score"] >= float(_cfg["thresholds"]["oversold_min_score"])
        and s["flags"]["oversold"]
        and s["tech"].get("oversold_signals", 0)
        >= float(_cfg["thresholds"]["oversold_signals_min"])
        and not s["flags"]["high_pos"]
    ]
    merged = {s["member"]["code"]: s for s in shortlist_src}
    for s in oversold_backup:
        merged.setdefault(s["member"]["code"], s)
    # ---- 2026-09-16 v75 用户确认：候选不足时【板块内放宽门槛补齐】----
    # 背景：用户要求无论行情最少推荐三支；若严守 min_score 预筛后入池股票不足，
    # 决策层就凑不齐 min_picks 只。处理：仍在【本次已选板块范围内】（pool 已做过板块
    # 语义校验，不会跨板块），逐级下调分数门槛继续下探，直到候选数达到 shortlist_relax_floor
    # （默认12只，远大于 min_picks，给决策层留出挑选余地），或已无股可加。
    # 仍然硬排除：出货嫌疑（dump）、ST、涨停股——这些已在更上游剔除，不因补齐而放宽。
    relax_floor = int((_cfg.get("thresholds") or {}).get("shortlist_relax_floor", 12))
    relax_min_score = min_score
    while len(merged) < relax_floor and relax_min_score > 0:
        relax_min_score -= 1
        added = 0
        for s in scored:
            if len(merged) >= relax_floor:
                break
            code = s["member"].get("code")
            if code in merged or s["flags"].get("dump"):
                continue
            if s["score"] >= relax_min_score:
                s["score_relaxed"] = True
                merged[code] = s
                added += 1
        if added == 0 and relax_min_score <= 0:
            break
    shortlist_sorted = sorted(
        merged.values(), key=lambda x: (-x["score"], str(x["member"].get("code") or ""))
    )
    # 2026-09-16 v75：短名单保留放宽下限只数，确保决策层能凑齐 3~5 只（原有 top_n 截断已放宽）
    _shortlist_cap = max(int(top_n), relax_floor)
    shortlist = shortlist_sorted[:_shortlist_cap]

    # 对预筛通过的再拉尾盘分时（第3层主力资金意图：尾盘温和推升/最后5分钟暴力拉升）
    tail_map: dict = {}

    def _pull_tail(code):
        try:
            return code, fetch_tail(code)
        except Exception:
            return code, None

    with ThreadPoolExecutor(max_workers=8) as ex:
        for code, tail in ex.map(_pull_tail, [s["member"]["code"] for s in shortlist]):
            if tail and not tail.get("error"):
                tail_map[code] = tail

    def _pull_fund(s):
        m = s["member"]
        # 本次推荐已经统一批量尝试TDX；长分析超过TTL也不逐只重复付费。
        fund = m.get("fund_evidence") or _fetch_stock_fund_em(
            m["code"], m.get("amount"), m.get("time"), force
        )
        if fund:
            m.update(
                main_inflow=fund["net"],
                main_inflow_pct=fund["ratio"],
                fund_evidence=fund,
            )

    with ThreadPoolExecutor(max_workers=4) as ex:
        list(ex.map(_pull_fund, shortlist))

    def _brief(s):
        m = s["member"]
        t = s["tech"]
        _sc = next(
            (
                sector_confirmation_map.get(x)
                for x in (m.get("selected_sectors") or [])
                if sector_confirmation_map.get(x)
            ),
            {},
        )
        return {
            "code": m.get("code"),
            "name": m.get("name"),
            "pct": m.get("pct"),
            "hybk": m.get("industry", ""),
            "selected_sectors": m.get("selected_sectors", []),
            "sector_confirmation": _sc,
            "main_inflow": m.get("main_inflow"),
            "main_inflow_pct": m.get("main_inflow_pct"),
            "turnover": m.get("turnover"),
            "last": m.get("last"),
            "high": m.get("high"),
            "low": m.get("low"),
            "vol_ratio": m.get("vol_ratio"),
            "score": s["score"],
            "reasons": s["reasons"],
            "flags": s["flags"],
            "ma20": t.get("ma20"),
            "macd_dif": t.get("macd_dif"),
            "rsi14": t.get("rsi14"),
            "pos_in_60d": t.get("pos_in_60d"),
            "chip_conc": t.get("chip_conc"),
            "oversold_signals": t.get("oversold_signals", 0),
        }

    def _full(s):
        m = s["member"]
        code = m.get("code")
        news = news_all
        # 个股所属行业板块是否命中"资金流入但板块涨不动"（护盘不涨→避险资金迹象）
        _hybk = str(m.get("industry") or "")
        _flow_guard = False
        for _bn in defensive_flow_sectors:
            if _bn and (_bn in _hybk or _hybk in _bn):
                _flow_guard = True
                break
        _sector_confirmation = next(
            (
                sector_confirmation_map.get(x)
                for x in (m.get("selected_sectors") or [])
                if sector_confirmation_map.get(x)
            ),
            {},
        )
        base_prob, base_detail = compute_base_gap_prob(
            {
                "code": code,
                "name": m.get("name"),
                "pct": m.get("pct"),
                "last": m.get("last"),
                "hybk": m.get("industry", ""),
                "selected_sectors": m.get("selected_sectors", []),
                "sector_confirmation": _sector_confirmation,
                "main_inflow": m.get("main_inflow"),
                "main_inflow_pct": m.get("main_inflow_pct"),
                "turnover": m.get("turnover"),
                "high": m.get("high"),
                "low": m.get("low"),
                "vol_ratio": m.get("vol_ratio"),
                "score": s["score"],
                "reasons": s["reasons"],
                "flags": s["flags"],
                "tail": tail_map.get(code),
                "_limit_up_count": limit_up_count,
                "_limit_source": _mk.get("pool_source"),
                "_limit_source_time": _mk.get("pool_source_time"),
                "fund_evidence": m.get("fund_evidence"),
                "analysis_date": _mk.get("analysis_date"),
                "_sector_chg5": sector_chg5_med,
                "_sector_confirmation": _sector_confirmation,
                "_sector_flow_guard": _flow_guard,
                "_market_vol_ratio": market_vol_ratio,  # 大盘缩量判定（缩量环境强化补涨/分歧）
                "_market_above_ma20": market_above_ma20,  # 大盘20日线之上=上升环境（炸板调权/空头趋势扣分）
                "_market_regime": market_regime,  # 市场阶段：main_rise/rotation/weak（概率计算参考）
                "_mktcap_bn": m.get(
                    "mktcap_bn"
                ),  # 总市值（亿，溢价回测：>80亿溢价率98%+）
                "_pb": m.get("pb"),  # 市净率（溢价回测：PB>6溢价率98.3%）
                "tag": m.get("tag"),  # 候选类型：zt=涨停 / zb=炸板（炸板按环境调权重）
                "_seesaw": seesaw,  # 科技vs防御跷跷板信号（防御强→次日科技修复/防御一日游）
            },
            s["tech"],
            _cfg,
            news,
        )
        # 2026-08-24 六维评分（技术/筹码/资金/消息/情绪/板块，确定性计算）
        six_dim = compute_six_dim(
            {
                "code": code,
                "name": m.get("name"),
                "pct": m.get("pct"),
                "last": m.get("last"),
                "hybk": m.get("industry", ""),
                "selected_sectors": m.get("selected_sectors", []),
                "sector_confirmation": _sector_confirmation,
                "main_inflow": m.get("main_inflow"),
                "main_inflow_pct": m.get("main_inflow_pct"),
                "turnover": m.get("turnover"),
                "vol_ratio": m.get("vol_ratio"),
                "score": s["score"],
                "reasons": s["reasons"],
                "flags": s["flags"],
                "tail": tail_map.get(code),
                "_limit_up_count": limit_up_count,
                "_limit_source": _mk.get("pool_source"),
                "_limit_source_time": _mk.get("pool_source_time"),
                "fund_evidence": m.get("fund_evidence"),
                "analysis_date": _mk.get("analysis_date"),
                "_sector_chg5": sector_chg5_med,
                "_sector_confirmation": _sector_confirmation,
                "_sector_flow_guard": _flow_guard,
                "_market_vol_ratio": market_vol_ratio,
                "_market_shrink": market_shrink,
                "_market_regime": market_regime,  # 市场阶段（六维评分参考）
                "_same_day_surge_exempt": main_rise_mode,
                "_mktcap_bn": m.get("mktcap_bn"),
                "_pb": m.get("pb"),
                "_seesaw": seesaw,
            },
            s["tech"],
            _cfg,
            news,
        )
        # 2026-09-13 v73 利率环境 × 六维结构：不做统一权重再分配。
        # 先算出该股六维的原始结构（趋势组/个股组/催化组）与环境暴露度；
        # 结构关系与调整需在候选池内按相对分位统一判定（见下方 fulls 后的 finalize）。
        _stock_probe = {
            "code": code,
            "pct": m.get("pct"),
            "main_inflow": m.get("main_inflow"),
            "main_inflow_pct": m.get("main_inflow_pct"),
            "vol_ratio": m.get("vol_ratio"),
            "_mktcap_bn": m.get("mktcap_bn"),
            "_pb": m.get("pb"),
        }
        _structure_raw = compute_dim_structure_raw(
            six_dim, _stock_probe, rate_env, _cfg
        )
        return {
            "code": code,
            "name": m.get("name"),
            "pct": m.get("pct"),
            "last": m.get("last"),
            "hybk": m.get("industry", ""),
            "selected_sectors": m.get("selected_sectors", []),
            "sector_confirmation": _sector_confirmation,
            "main_inflow": m.get("main_inflow"),
            "main_inflow_pct": m.get("main_inflow_pct"),
            "turnover": m.get("turnover"),
            "vol_ratio": m.get("vol_ratio"),
            "score": s["score"],
            "score_relaxed": bool(
                s.get("score_relaxed")
            ),  # 2026-09-16 v75：因板块内放宽门槛入池
            "reasons": s["reasons"],
            "flags": s["flags"],
            "predicted_close": base_detail.get("predicted_close"),
            "base_gap_prob": base_prob,
            "base_gap_detail": base_detail,
            "same_day_surge_degraded": bool(
                base_detail.get("same_day_surge_risk")
                and not base_detail.get("same_day_surge_exempt")
            ),
            "six_dim": six_dim,  # 六维评分（技术/筹码/资金/消息/情绪/板块）
            "_structure_raw": _structure_raw,  # 原始结构（待池内统一 finalize 后写入 six_dim_structure）
            "source": m.get("source") or "数据不足",
            "source_time": m.get("time") or s["tech"].get("source_time"),
            "membership_sources": m.get("membership_sources", []),
            "fund_evidence": m.get("fund_evidence"),
            "analysis_date": _mk.get("analysis_date"),
            "tech": s["tech"],
            "tail": tail_map.get(code),  # 尾盘分时（可能为 null）
            "market_vol_ratio": market_vol_ratio,  # 大盘量比（前端可展示缩量环境）
            "mktcap_bn": m.get("mktcap_bn"),
            "seesaw": seesaw,  # 跷跷板信号（前端可展示）
            "market_regime": market_regime,  # 市场阶段：main_rise/rotation/weak
            "dragon_tiger": {
                "on_list": code in dragon_tiger_codes,
                "institutional_net": dragon_tiger_net.get(code, 0),
            }
            if dragon_tiger_codes
            else None,  # 2026-09-11 龙虎榜数据
        }

    # 2026-09-11 三层条件概率模型重构：自上而下三层过滤
    # 第一层：市场环境评分（决定最大推荐数量和仓位策略）
    # 第二层：板块轮动力评分（前置过滤器，评分低于阈值的板块不入选）
    # 第三层：个股六维评分（现有逻辑不变）
    # 2026-09-11 新增情报源集成：北向资金/商品期货注入市场环境评分，龙虎榜注入个股评分
    northbound = fetch_northbound_flow(force=force)
    commodities = fetch_commodities(force=force)
    dragon_tiger = fetch_dragon_tiger(force=force)
    concept_flow = fetch_concept_flow(force=force)
    market_env = compute_market_env_score(
        _mk, market_vol_ratio, market_above_ma20, _cfg
    )
    nb_net = northbound.get("today_net")
    nb_trend = str(northbound.get("trend") or "unknown")
    # 外围与利率仍供风险解释/六维结构，不篡改市场40/30/20/10权重。
    # 重新分层（北向资金/商品可能改变分层）
    # 2026-09-16 v75：分层只决定【仓位建议/风险强度】，不再裁剪推荐家数——
    # 实际家数区间固定为 decision.min_picks~decision.top_n（默认 3~5 只），任何行情都至少 min_picks 只。
    mf = _cfg.get("market_filter") or {}
    weak_th = float(mf.get("weak_score_threshold", 40))
    neutral_th = float(mf.get("strong_score_threshold", 70))
    _d75 = _cfg.get("decision") or {}
    _min_picks75 = 3
    _top_n75 = 5
    if market_env["score"] is not None and market_env["score"] >= neutral_th:
        market_env["level"] = "strong"
        market_env["max_picks"] = _top_n75
        market_env["position_ratio"] = 0.6
    elif market_env["score"] is not None and market_env["score"] >= weak_th:
        market_env["level"] = "neutral"
        market_env["max_picks"] = _top_n75
        market_env["position_ratio"] = 0.3
    else:
        market_env["level"] = "weak" if market_env["score"] is not None else "unknown"
        market_env["max_picks"] = _top_n75
        market_env["position_ratio"] = 0.15
    market_env["min_picks"] = _min_picks75  # 该行情下最少推荐家数（所有分层一致）
    market_env["position_note"] = (
        "强势市场：正常仓位 60-80%"
        if market_env["level"] == "strong"
        else (
            "震荡市场：控制仓位 30-50%"
            if market_env["level"] == "neutral"
            else "市场缺项：按保守仓位≤20%，不减少家数"
            if market_env["score"] is None
            else "弱市：轻仓 ≤20%，但不减少推荐家数（保底最少推荐）"
        )
    )
    market_env["northbound"] = {
        "today_net": nb_net,
        "trend": nb_trend,
        "cum_5d": northbound.get("cum_5d"),
    }
    market_env["commodities"] = commodities
    sector_rotation = compute_sector_rotation_score(
        sector_names,
        sector_flow_all,
        sector_confirmation_map,
        sector_chg5_med,
        seesaw,
        _cfg,
        news=news_all,
    )
    # 龙虎榜数据供个股评分使用（后文 _full 中检查候选是否在龙虎榜上）
    dragon_tiger_codes = {
        str(d.get("code"))
        for d in dragon_tiger
        if isinstance(d, dict) and d.get("code")
    }
    dragon_tiger_net = {
        str(d.get("code")): _num(d.get("institutional_net"))
        for d in dragon_tiger
        if isinstance(d, dict) and d.get("code")
    }
    # 2026-09-13 v73 利率环境判定：外部美债收益率 + 国内流动性（Shibor 趋势/人民币汇率）
    # 输出“压力类型”（duration 远期贴现 / valuation 估值 / funding 资金链），不输出维度权重、
    # 不涉及任何行业或个股名单；个股差异由 compute_dim_structure 按其自身数据推断。
    _us_yield_price = (
        _num((commodities.get("us_10y_yield") or {}).get("price")) if commodities else 0
    )
    liquidity = fetch_domestic_liquidity(force=force)
    rate_env = detect_rate_environment(_us_yield_price, liquidity, _cfg)
    fulls = [_full(s) for s in shortlist]
    # 2026-09-13 v73 六维结构统一判定（池内相对分位，避免六维基线差异导致的失真）：
    # 结构调整作为确定性、有上限、可追溯的修正项并入概率（保持单一概率口径），
    # 不新增维度、不写死赛道，个股差异由自身结构与环境暴露度决定。
    _raw_map = {
        f["code"]: f.get("_structure_raw") for f in fulls if f.get("_structure_raw")
    }
    _struct_map = finalize_dim_structure(_raw_map, rate_env, _cfg)
    for f in fulls:
        _st = _struct_map.get(f["code"]) or {
            "relation": "neutral",
            "adj": 0,
            "data_insufficient": True,
            "missing_dims": [
                k for k, v in f["six_dim"].items() if v.get("score") is None
            ],
            "hits": ["六维结构缺项，暂不判定共振/背离，不做结构加减分"],
        }
        f.pop("_structure_raw", None)
        f["six_dim_structure"] = _st
        _sadj = _num(_st.get("adj"))
        if _sadj:
            f["base_gap_prob"] = round(
                max(0.0, min(_num(f.get("base_gap_prob")) + _sadj, 100.0)), 1
            )
            _bd = f.setdefault("base_gap_detail", {})
            _bd.setdefault("hits", []).extend(_st.get("hits", []))
            _bd["structure_adj"] = _sadj
    _d = _cfg.get("decision") or {}
    decision_enabled = bool(_d.get("enabled", True))
    decision_top_n = 5
    min_picks = 3
    # ---- 2026-09-16 v75 用户明确要求：无论行情如何，最少推荐三支 ----
    # 旧逻辑（v68~v74）：effective_top_n = min(top_n, market_max_picks)，弱市只推1只、震荡2只——
    # 不符合用户“无论行情最少三家”的要求。
    # 新逻辑：家数目标 = 行情档位 clamp 到 [min_picks, decision_top_n]——
    # 弱市=3只（保底）、震荡=4只、强势=5只（上限）；
    # 行情分层只影响仓位建议（market_filter.position_ratio）与风险提示，
    # **任何行情下都不会低于 min_picks（默认3只）**；仅当板块内确实无票可补时才会少推。
    mf = _cfg.get("market_filter") or {}
    int(market_env.get("max_picks", decision_top_n))
    effective_top_n = decision_top_n
    # market_limited：仅当行情档位低于上限时为 True（展示用，不代表家数被压到3以下）
    market_limited = effective_top_n < decision_top_n
    # ---- 2026-09-13 v74 / 2026-09-16 v75：趋势优先 ----
    # 趋势明确向好时按上限推满；弱市也保底 min_picks（不因情绪/量能分减少家数）。
    trend_priority = bool(mf.get("trend_priority_enabled", True))
    idxs_p = (_mk.get("indexes") or []) if isinstance(_mk, dict) else []
    idx_trend_p = (
        str(_mk.get("index_trend") or "未知") if isinstance(_mk, dict) else "未知"
    )
    above20_cnt = sum(1 for i in idxs_p if i.get("above_ma20"))
    bull_align_cnt = sum(1 for i in idxs_p if i.get("bull_align"))
    consec_up_max = max((int(i.get("consec_up_days") or 0) for i in idxs_p), default=0)
    t_min_above20 = int(mf.get("trend_priority_above20_min", 2))
    t_min_bull = int(mf.get("trend_priority_bull_align_min", 2))
    t_min_consec = int(mf.get("trend_priority_consec_up_days_min", 2))
    # 趋势向好（任一成立，确定性判定）：
    #   a) 指数趋势向上 且 至少 N 个指数站上20日线
    #   b) 至少 M 个指数多头排列（ma5>ma10>ma20）
    #   c) 至少一个指数连续上涨 ≥ K 个交易日（短周期强势启动）
    trend_good = bool(idxs_p) and (
        (idx_trend_p == "向上" and above20_cnt >= t_min_above20)
        or (bull_align_cnt >= t_min_bull)
        or (consec_up_max >= t_min_consec)
    )
    # 趋势明显走弱（趋势优先的边界）：指数趋势向下 且 无任何指数站上20日线。
    # 注：v75 起弱市【不再减少推荐家数】（只降仓位），trend_priority_applied 仅用于
    # 标记“按上限推满”的场景，供前端/LLM 解读家数是否受趋势支持。
    trend_bad = idx_trend_p == "向下" and above20_cnt == 0
    if trend_priority and trend_good and not trend_bad:
        effective_top_n = max(
            effective_top_n, int(mf.get("trend_priority_top_n", decision_top_n))
        )
        trend_priority_applied = True
    else:
        trend_priority_applied = False
    effective_top_n = max(min_picks, min(effective_top_n, decision_top_n))
    min_gap = float(_d.get("min_gap", 70.0))
    valid = [
        f
        for f in fulls
        if f.get("base_gap_prob") is not None
        and not f.get("base_gap_detail", {}).get("chase_risk")
    ]
    market_shrink_now = market_shrink

    def _decision_key(x):
        dim = x.get("six_dim") or {}
        tech_score = _num((dim.get("tech") or {}).get("score"))
        chip_score = _num((dim.get("chip") or {}).get("score"))
        mktcap = _num(x.get("mktcap_bn"))
        # 缩量时小盘微盘轻微加分（仅作为同分情况下的微调，不是强约束）
        size_bonus = (
            1
            if market_shrink_now
            and 0
            < mktcap
            <= float((_cfg.get("thresholds") or {}).get("smallcap_max", 100.0))
            else 0
        )
        # 2026-09-13 v73 六维结构参与排序：以结构调整 adj 作为同分裁决键，
        # 不篡改 base_gap_prob、不新增维度；仅当概率相同时才按结构优劣排序。
        struct_adj = _num((x.get("six_dim_structure") or {}).get("adj"))
        struct_score = _num((x.get("six_dim_structure") or {}).get("structure_score"))
        return (
            -_num(x.get("base_gap_prob")),
            -struct_adj,
            -struct_score,
            -tech_score,
            -chip_score,
            -size_bonus,
            str(x.get("code") or ""),
        )

    valid.sort(key=_decision_key)
    if decision_enabled:
        hard = [f for f in valid if f["base_gap_prob"] >= min_gap]
        decision_picks = hard[:effective_top_n]
        for f in decision_picks:
            if f.get("score_relaxed"):
                f["score_relaxed_pick"] = True
        fallback = [f for f in valid if f not in decision_picks]
        # 不足 effective_top_n 时从剩余候选按概率降序补齐，降级票必须显式标记并提示风险。
        # 2026-09-16 v75：只要候选池还有非追高票，就至少凑满 min_picks（默认3只）——
        # 弱市同样保底，行情只影响仓位建议（market_filter.position_ratio）。
        for f in fallback:
            if len(decision_picks) >= effective_top_n:
                break
            f["is_degraded"] = True
            # 2026-09-16 v75：记录该降级票是否来自“板块内放宽门槛”的补齐
            if f.get("score_relaxed"):
                f["score_relaxed_pick"] = True
            decision_picks.append(f)
        # 候选不足 min_picks 时的差额（仅当板块内确实无票可补：候选池真空或只剩追高票）
        picks_short = max(0, min_picks - len(decision_picks))
        # 第二层过滤：板块轮动评分低于阈值时，所有推荐标记降级（不硬排除但提示风险）
        if sector_rotation.get("filtered"):
            for f in decision_picks:
                f["sector_filtered"] = True
    else:
        decision_picks = []
        picks_short = 0
    # 2026-09-16 v75：本次因“板块内放宽门槛”而进入候选池的只数（可追溯）
    relaxed_shortlist_count = len([s for s in shortlist if s.get("score_relaxed")])
    relaxed_pick_count = len([f for f in decision_picks if f.get("score_relaxed_pick")])

    return {
        "sectors": sectors,
        "total": total,
        "bj_excluded": bj_excluded,
        "st_excluded": st_excluded,
        "sector_mismatch_excluded": sector_mismatch_excluded,
        "kline_missing": kline_missing,
        "analyzed": analyzed,
        "analysis_date": _mk.get("analysis_date"),
        "membership": out.get("membership", []),
        "coverage": {
            "missing_sectors": out.get("missing_sectors", []),
            "quote_missing": out.get("quote_missing", 0),
            "quote_date_excluded": out.get("quote_date_excluded", 0),
        },
        "sector_chg5_med": sector_chg5_med,  # 板块近5日涨幅中位数（跌多补涨/涨多分歧判断依据）
        "sector_chg5_mean": sector_chg5_mean,  # 板块近5日涨幅均值（展示用）
        "sector_confirmation": sector_confirmation_map,
        "seesaw": seesaw,  # 科技vs防御跷跷板信号（mode/desc/资金对比）
        "market_regime": market_regime,  # 市场阶段：main_rise/rotation/weak（上下文，非强约束）
        "market_regime_desc": regime_desc,  # 市场阶段描述
        "market_env_score": market_env,  # 2026-09-11 三层条件概率第一层：市场环境评分（含北向资金+商品期货）
        "sector_rotation_score": sector_rotation,  # 2026-09-11 三层条件概率第二层：板块轮动力评分（含概念板块资金流）
        "northbound_flow": northbound,  # 2026-09-11 北向资金
        "dragon_tiger": dragon_tiger,  # 2026-09-11 龙虎榜
        "commodities": commodities,  # 2026-09-11 商品期货/美债/美元
        "concept_flow": concept_flow,  # 2026-09-11 概念板块资金流
        "rate_environment": {  # 2026-09-13 v73 利率环境（外部美债 + 国内流动性；非独立维度）
            **rate_env,
            "liquidity": liquidity,  # 国内流动性原数据（Shibor/汇率，可追溯）
            "structure_note": "环境只提供压力类型(duration/valuation/funding)，个股差异由 six_dim_structure 按自身数据推断，不做统一权重再分配",
        },
        "limit_up_excluded": "涨停股已在成分股接口剔除（买不到）",
        "limit_up_excluded2": limit_up_excluded2,  # 涨停二次确认剔除数（2026-08-22 保险）
        "score_threshold": {"min_score": min_score, "top_n": top_n},
        "shortlist_count": len(shortlist),
        "major_events": _build_major_events({"em_fast_news": news_all}),
        "diagnostics": _diag,  # 板块匹配失败诊断（2026-08-22 新增）
        "members": [_brief(s) for s in scored],  # 全量明细摘要（证明覆盖所有股票）
        "shortlist": fulls,
        "decision_picks": decision_picks,  # 规则裁决结果（确定性，前端直接采用）
        "decision": {
            "enabled": decision_enabled,
            "llm_adjust_max": float(_d.get("llm_adjust_max", 3.0)),
            "min_gap": min_gap,
            "top_n": effective_top_n,  # 实际生效的最大推荐数
            "min_picks": min_picks,  # 2026-09-16 v75：无论行情最少推荐只数（默认3）
            "original_top_n": decision_top_n,  # 原始配置的最大推荐数（默认5）
            # 2026-09-16 v75：行情档位决定的推荐家数目标（已 clamp 到 min_picks~top_n）
            "market_limited": market_limited,
            "market_level": market_env.get("level"),
            "position_ratio": market_env.get("position_ratio"),  # 行情只影响仓位建议
            "position_note": market_env.get("position_note"),
            "picks_short": picks_short,  # 板块内确实凑不足 min_picks 时的差额（0=已满足）
            "relaxed_count": len([f for f in decision_picks if f.get("is_degraded")]),
            # 2026-09-13 v74 / 2026-09-16 v75 趋势优先：趋势向好时按上限推满（不被情绪/量能分拖累）
            "trend_priority_applied": trend_priority_applied,
            "trend_good": trend_good,
            "trend_detail": {
                "index_trend": idx_trend_p,
                "above_ma20_count": above20_cnt,
                "bull_align_count": bull_align_cnt,
                "consec_up_max": consec_up_max,
            },
            "count": len(decision_picks),
            "degraded_count": len([f for f in decision_picks if f.get("is_degraded")]),
            "fallback": bool(
                decision_enabled
                and len([f for f in decision_picks if f.get("is_degraded")]) > 0
            ),
        },
        # 2026-09-16 v75：板块内放宽门槛补齐的可追溯统计（不跨板块、不用 ST/涨停股补数）
        "relaxed_picks": {
            "shortlist_relaxed": relaxed_shortlist_count,
            "picks_relaxed": relaxed_pick_count,
            "relax_floor": int(
                (_cfg.get("thresholds") or {}).get("shortlist_relax_floor", 12)
            ),
            "scope": "仅限本次已选板块成分股；板块内无票可补时如实少推并提示",
        },
        "elapsed_ms": round((time.time() - t0) * 1000),
        "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


# ---------------- 自动复盘：找差异原因 + 生成改进建议（供 LLM 精炼） ----------------


def verify_recommendation_windows(
    items: list, force: bool = False, date: str | None = None
) -> dict:
    """P1（2026-09-13 v74）：批量校验推荐记录在【次日 9:30-9:50 窗口】的真实命中结果。

    解决的根因：推荐记录里只有推荐依据（gap_prob/six_dim/reasons），没有次日实际表现标签，
    导致复盘/校准没有对照数据（"概率85%的票实际命中率多少"无从统计）。
    本函数对每条推荐逐只算窗口冲高/末时点/是否命中，产出可回写的标签，供：
      · 前端把标签回写进 recommendations.picks（window_hit / window_high_pct / at_end_pct / verified_at）
      · 统计概率校准曲线（各概率分档的真实命中率）与维度胜率（哪一维高分才真有效）

    入参 items: [{id, date, picks:[{code,...}]}]，date 为推荐日（次日才可校验）。
    返回 {results: [{id, date, picks:[{code, name, prob, window_hit, window_high_pct, at_end_pct, ...}]}],
          stats: {total, verified, hits, hit_rate, by_prob_band: {...}}, verified_at}
    确定性：同一份行情数据→同一结果；窗口口径与推荐/复盘完全共用（window_start/end + hit_min/end_floor）。
    """
    cfg = load_rules_config()
    t = cfg.get("thresholds") or {}
    out_items: list = []
    total_picks = 0
    verified_picks = 0
    hit_picks = 0
    by_band: dict = {}
    for it in items or []:
        rec_id = it.get("id")
        rec_date = str(it.get("date") or "")
        picks = it.get("picks") or []
        if not isinstance(picks, list):
            picks = []
        out_picks: list = []
        for p in picks:
            code = str(p.get("code") or "").strip()
            if not code:
                continue
            total_picks += 1
            # 追加第1轮（监工纠偏）：与 GET /window 共用同一实现
            # fetch_window_for_recommendation —— 可信交易所日历、次一真实交易日、
            # 同口径未复权基准、分钟high窗口最高、真实9:50末价、原始精度判定；
            # 数据不足 → verified=False + data_insufficient，绝不补0、绝不判命中。
            w = fetch_window_for_recommendation(code, rec_date, force=force)
            entry = {
                "code": code,
                "name": p.get("name"),
                "gap_prob": p.get("gap_prob"),
                "verified": False,
            }
            if w and not w.get("data_insufficient") and not w.get("error"):
                entry.update(
                    {
                        "verified": True,
                        "window_date": w.get("next_trading_day"),
                        "window_high_pct": w.get("window_high_pct"),
                        "at_end_pct": w.get("at_end_pct"),
                        "open_pct": w.get("open_pct"),
                        "window_hit": bool(w.get("hit")),
                        "hit_min_pct": w.get("hit_min_pct"),
                        "base_close": w.get("base_close"),
                    }
                )
                verified_picks += 1
                if w.get("hit"):
                    hit_picks += 1
                # 概率分档统计（每 10 分一档）：真实命中率 vs 系统概率，用于校准
                gp = p.get("gap_prob")
                if gp is not None:
                    band = int(_num(gp) // 10) * 10
                    b = by_band.setdefault(band, {"n": 0, "hits": 0})
                    b["n"] += 1
                    if w.get("hit"):
                        b["hits"] += 1
            else:
                entry["error"] = (w or {}).get("reason") or (w or {}).get(
                    "error", "窗口数据不足"
                )
                entry["data_insufficient"] = bool((w or {}).get("data_insufficient"))
            out_picks.append(entry)
        out_items.append({"id": rec_id, "date": rec_date, "picks": out_picks})
    for band, b in by_band.items():
        b["hit_rate"] = round(b["hits"] / b["n"] * 100, 1) if b["n"] else None
    return {
        "results": out_items,
        "stats": {
            "total": total_picks,
            "verified": verified_picks,
            "hits": hit_picks,
            "hit_rate": round(hit_picks / verified_picks * 100, 1)
            if verified_picks
            else None,
            "by_prob_band": dict(sorted(by_band.items())),
            "window": {
                "start": t.get("window_start", "0930"),
                "end": t.get("window_end", "0950"),
                "hit_min_pct": t.get("window_hit_min_pct", 1.0),
                "end_floor_pct": t.get("window_end_floor_pct", -1.0),
            },
        },
        "verified_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def review_analyze(codes: list, force: bool = False):
    """对指定股票（推荐记录里的 picks）拉取：当前真实行情 + 昨日技术面 + 尾盘分时 + 规则引擎评分 + 次日分钟窗口。
    前端把推荐日快照（market/新闻）与次日实际表现一并拼给 LLM，由 LLM 生成差异原因与改进建议。
    返回每只股票的复盘原料：实时行情(今开/昨收/最新) + 9:30-9:50窗口走势(2026-08-24新口径) + 规则引擎评分 + tech + tail。"""
    t0 = time.time()
    cfg = load_rules_config()
    codes = [str(c).strip() for c in codes if str(c).strip()]
    out = []

    def _pull(code):
        try:
            q = fetch_quote(code, force=force)
            if not q:
                return code, None
            tech = fetch_kline_analysis(code, force=force)
            if tech and tech.get("error"):
                tech = None
            tail = fetch_tail(code)
            if tail and tail.get("error"):
                tail = None
            # 2026-08-24 新口径：次日 9:30-9:50 分钟窗口（冲高/末时点/命中判定）
            window = fetch_minute_window(code, force=force)
            if window and window.get("error"):
                window = None
            member = {
                "code": code,
                "name": q.get("name", ""),
                "pct": q.get("change_pct", 0),
                "main_inflow": 0,
                "main_inflow_pct": 0,
                "turnover": q.get("turnover", 0),
                "vol_ratio": 0,
            }
            score, reasons, flags = _score_stock(member, tech or {}, cfg)
            return code, {
                "code": code,
                "name": q.get("name", ""),
                "quote": q,  # 含 open/prev_close/last/change_pct
                "window": window,  # 9:30-9:50 窗口走势（新口径命中判定）
                "tech": tech,
                "tail": tail,
                "score": score,
                "reasons": reasons,
                "flags": flags,
            }
        except Exception as e:
            return code, {"code": code, "error": str(e)}

    with ThreadPoolExecutor(max_workers=8) as ex:
        for code, r in ex.map(_pull, codes):
            if r:
                out.append(r)
    return {
        "stocks": out,
        "rules_config": cfg,
        "elapsed_ms": round((time.time() - t0) * 1000),
        "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


# ---------------- 2026-09-11 新增情报源：北向资金/龙虎榜/商品期货/概念板块资金流/全市场个股资金流 ----------------


def fetch_northbound_flow(force: bool = False) -> dict:
    """北向资金（沪深港通）实时净流入和历史趋势。东财 datacenter RPT_MUTUAL_DEAL_HISTORY。
    返回 {today_net, today_buy, today_sell, history: [{date, net, buy, sell}], trend}。
    北向资金是 A 股最重要的边际定价资金：大幅净流入→次日上涨概率高，大幅净流出→次日下跌概率高。
    """
    out = {
        "today_net": None,
        "today_buy": None,
        "today_sell": None,
        "history": [],
        "trend": "unknown",
    }
    try:
        import urllib.parse

        params = {
            "reportName": "RPT_MUTUAL_DEAL_HISTORY",
            "sortColumns": "TRADE_DATE",
            "sortTypes": "-1",
            "pageSize": "10",
            "pageNumber": "1",
            "columns": "ALL",
        }
        url = (
            "https://datacenter-web.eastmoney.com/api/data/v1/get?"
            + urllib.parse.urlencode(params)
        )
        raw = http_get(
            url, headers={"Referer": "https://data.eastmoney.com/"}, force=force
        )
        d = json.loads(raw)
        items = (d.get("result") or {}).get("data") or []
        for it in items:
            date = str(it.get("TRADE_DATE") or "")[:10]
            if any(
                it.get(k) in (None, "", "-")
                for k in ("NET_DEAL_AMT", "BUY_AMOUNT", "SELL_AMOUNT")
            ):
                out["error"] = "北向所需金额字段不足"
                continue
            net = _num(it.get("NET_DEAL_AMT"))
            buy = _num(it.get("BUY_AMOUNT"))
            sell = _num(it.get("SELL_AMOUNT"))
            entry = {
                "date": date,
                "net": round(net / 1e4, 2),
                "buy": round(buy / 1e4, 2),
                "sell": round(sell / 1e4, 2),
            }
            out["history"].append(entry)
        if out["history"]:
            out["today_net"] = out["history"][0]["net"]
            out["today_buy"] = out["history"][0]["buy"]
            out["today_sell"] = out["history"][0]["sell"]
            # 趋势：近5日累计净流入
            recent = out["history"][:5]
            cum_net = sum(e["net"] for e in recent)
            if cum_net > 100:
                out["trend"] = "大幅净流入"
            elif cum_net > 20:
                out["trend"] = "净流入"
            elif cum_net < -100:
                out["trend"] = "大幅净流出"
            elif cum_net < -20:
                out["trend"] = "净流出"
            else:
                out["trend"] = "平衡"
            out["cum_5d"] = round(cum_net, 2)
        LAST_GOOD["northbound"] = out
    except Exception as e:
        prev = LAST_GOOD.get("northbound")
        if prev:
            return prev
        out["error"] = str(e)[:100]
    return out


def fetch_dragon_tiger(force: bool = False, days: int = 1) -> list:
    """龙虎榜（机构/游资席位买卖明细）。东财 datacenter RPT_DAILYBILLBOARD_DETAILS。
    返回 [{code, name, date, reason, net_buy, buy_amount, sell_amount, institutional_net, ...}]。
    知名游资买入=次日溢价概率高，机构卖出=兑现信号。
    """
    out = []
    try:
        import urllib.parse

        yesterday = time.strftime(
            "%Y-%m-%d", time.localtime(time.time() - days * 86400)
        )
        params = {
            "reportName": "RPT_DAILYBILLBOARD_DETAILS",
            "sortColumns": "TRADE_DATE",
            "sortTypes": "-1",
            "pageSize": "50",
            "pageNumber": "1",
            "filter": f"(TRADE_DATE>='{yesterday}')",
            "columns": "ALL",
        }
        url = (
            "https://datacenter-web.eastmoney.com/api/data/v1/get?"
            + urllib.parse.urlencode(params)
        )
        raw = http_get(
            url, headers={"Referer": "https://data.eastmoney.com/"}, force=force
        )
        d = json.loads(raw)
        items = (d.get("result") or {}).get("data") or []
        for it in items:
            if any(
                it.get(k) in (None, "", "-")
                for k in ("NET_DEAL_AMT", "BUY_AMOUNT", "SELL_AMOUNT")
            ):
                continue
            out.append(
                {
                    "code": it.get("SECURITY_CODE", ""),
                    "name": it.get("SECURITY_NAME", ""),
                    "date": str(it.get("TRADE_DATE") or "")[:10],
                    "reason": it.get("EXPLAIN", ""),
                    "net_buy": _num(it.get("NET_DEAL_AMT")) / 1e4,
                    "buy_amount": _num(it.get("BUY_AMOUNT")) / 1e4,
                    "sell_amount": _num(it.get("SELL_AMOUNT")) / 1e4,
                    "deal_ratio": _num(it.get("DEAL_AMOUNT_RATIO")),
                    "institutional_net": _num(it.get("INSTITUTIONAL_NET_BUY")) / 1e4,
                }
            )
        LAST_GOOD["dragon_tiger"] = out
    except Exception as e:
        prev = LAST_GOOD.get("dragon_tiger")
        if prev:
            return prev
        out = [{"error": str(e)[:100]}]
    return out


def fetch_commodities(force: bool = False) -> dict:
    """商品期货/美债/美元指数。返回 {crude_oil, gold, copper, usd_index, us_10y_yield}。
    原油涨→石化/煤炭涨，黄金涨→贵金属涨，美债收益率升→成长股承压，美元强→北向流出。
    2026-09-13 修复：腾讯 hf_ 接口实际返回逗号分隔（原按 ~ 解析导致全空、美债恒为0）；
    美债/美元指数改用东财 171.US10Y / 100.UDI（腾讯 hf_TNX、hf_DINIW 已失效）。
    """
    out = {}
    # 1) 商品期货（腾讯 hf_，逗号分隔：现价,涨跌%,买,卖,高,低,时间,昨收,开,...日期,名称）
    try:
        raw = http_get(
            "https://qt.gtimg.cn/q=hf_CL,hf_GC,hf_HG", decode="gbk", force=force
        )
        for line in raw.strip().split(";"):
            line = line.strip()
            if not line or '"' not in line:
                continue
            body = line.split('"', 1)[1].rsplit('"', 1)[0]
            f = body.split(",")
            if len(f) < 14:
                continue
            price = _safe_float(f[0])
            chg_pct = _safe_float(f[1])
            name = f[13]
            if not price:
                continue
            if "原油" in name or "CL" in line:
                out["crude_oil"] = {"price": price, "chg_pct": chg_pct, "name": name}
            elif "黄金" in name or "GC" in line:
                out["gold"] = {"price": price, "chg_pct": chg_pct, "name": name}
            elif "铜" in name or "HG" in line:
                out["copper"] = {"price": price, "chg_pct": chg_pct, "name": name}
    except Exception:
        pass

    # 2) 美债10年期收益率 + 美元指数（东财，f43 为最小价位×100）
    def _em_quote(secid: str, fields: str = "f43,f58,f170") -> dict:
        try:
            raw = http_get(
                "http://push2delay.eastmoney.com/api/qt/stock/get?secid=%s&fields=%s"
                % (secid, fields),
                force=force,
            )
            d = json.loads(raw).get("data") or {}
            return d if isinstance(d, dict) else {}
        except Exception:
            return {}

    us10 = _em_quote("171.US10Y")
    if us10.get("f43") is not None:
        out["us_10y_yield"] = {
            "price": round(_num(us10.get("f43")) / 10000.0, 4),
            "chg_pct": round(_num(us10.get("f170")) / 100.0, 3),
            "name": us10.get("f58") or "美国10年期国债收益率",
        }
    udi = _em_quote("100.UDI")
    if udi.get("f43") is not None:
        out["usd_index"] = {
            "price": round(_num(udi.get("f43")) / 100.0, 2),
            "chg_pct": round(_num(udi.get("f170")) / 100.0, 3),
            "name": udi.get("f58") or "美元指数",
        }
    if out:
        LAST_GOOD["commodities"] = out
    else:
        prev = LAST_GOOD.get("commodities")
        if prev:
            return prev
    return out


def fetch_concept_flow(force: bool = False) -> list:
    """概念板块资金流（东财 push2delay fs=m:90+t:3）。返回 [{code, name, main_inflow, pct_change, inflow_pct}]。
    概念板块资金流向比行业板块更精准反映热点轮动方向。
    """
    out = []
    try:
        url = (
            "http://push2delay.eastmoney.com/api/qt/clist/get?fid=f62&po=1&pz=30&pn=1&np=1"
            "&fltt=2&invt=2&fs=m%3A90%2Bt%3A3&fields=f12,f14,f62,f3,f184"
        )
        raw = http_get(url, force=force)
        d = json.loads(raw)
        items = (d.get("data") or {}).get("diff") or []
        for it in items:
            out.append(
                {
                    "code": it.get("f12", ""),
                    "name": it.get("f14", ""),
                    "main_inflow": _num(it.get("f62")),
                    "pct_change": _num(it.get("f3")),
                    "inflow_pct": _num(it.get("f184")),
                }
            )
        LAST_GOOD["concept_flow"] = out
    except Exception as e:
        prev = LAST_GOOD.get("concept_flow")
        if prev:
            return prev
        out = [{"error": str(e)[:100]}]
    return out


def fetch_top_money_flow(force: bool = False, limit: int = 20) -> list:
    """全市场个股主力资金流 TopN（东财 push2delay fid=f62）。返回 [{code, name, main_inflow, inflow_pct, pct_change}]。
    发现资金真实主攻方向，不局限于已选板块。
    """
    out = []
    try:
        url = (
            "http://push2delay.eastmoney.com/api/qt/clist/get?fid=f62&po=1&pz=%d&pn=1&np=1"
            "&fltt=2&invt=2&fs=m%%3A0%%2Bt%%3A6,m%%3A0%%2Bt%%3A80,m%%3A1%%2Bt%%3A2,m%%3A1%%2Bt%%3A23"
            "&fields=f12,f14,f62,f184,f3" % limit
        )
        raw = http_get(url, force=force)
        d = json.loads(raw)
        items = (d.get("data") or {}).get("diff") or []
        for it in items:
            out.append(
                {
                    "code": it.get("f12", ""),
                    "name": it.get("f14", ""),
                    "main_inflow": _num(it.get("f62")),
                    "inflow_pct": _num(it.get("f184")),
                    "pct_change": _num(it.get("f3")),
                }
            )
        LAST_GOOD["top_money_flow"] = out
    except Exception as e:
        prev = LAST_GOOD.get("top_money_flow")
        if prev:
            return prev
        out = [{"error": str(e)[:100]}]
    return out


def _safe_float(v, default=0.0):
    """安全转浮点，处理东财/腾讯接口的 '-' 占位符。"""
    try:
        if v is None or v == "-" or v == "":
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


# ---------------- 汇总 ----------------
def fetch_all(force: bool = False):
    """一次拉全：大盘 + 涨停池 + 板块资金 + 快讯（并发）"""
    t0 = time.time()
    results: dict = {}
    with ThreadPoolExecutor(max_workers=6) as ex:
        f1 = ex.submit(fetch_market_temp, force)
        f2 = ex.submit(fetch_sector_flow, force)
        f3 = ex.submit(fetch_news, 25, force)
        f4 = ex.submit(fetch_sector_dict, force)
        f5 = ex.submit(fetch_gainers, 30, force)
        results["market"] = f1.result()
        results["sector_flow"] = f2.result()
        results["news"] = f3.result()
        results["sector_dict"] = f4.result()
        results["gainers"] = f5.result()
    results["elapsed_ms"] = round((time.time() - t0) * 1000)
    results["fetched_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    return results


# =====================================================================
# 周度总结分析（2026-08-24 用户重构要求）
# 场景：每周六自动启动（也可手动点），拉取过去 5 个交易日的
#   涨停池（含连板/炸板/封单）+ 全市场涨幅榜（非涨停强势股）+ 板块资金流 + 消息快讯，
# 对候选池逐日计算六维评分与次日窗口概率，聚合统计各维度信号胜率（哪些信号预示次日窗口上涨），
# 输出供 AI 生成周度总结报告的数据。
# 覆盖规模：涨停池 500 家/日 × 5 日 + 涨幅榜 100 只/日 × 5 日 ≈ 1000-2000 只次，
#   并发拉 K 线约 10-30 分钟（比全市场 5000+ 只快很多）。
# =====================================================================
def fetch_week_analyze(
    force: bool = False, days: int = 5, max_workers: int = 12
) -> dict:
    t0 = time.time()
    cfg = load_rules_config()
    # ---- 1) 生成过去 N 个交易日日期（跳过周末） ----
    dates: list[str] = []
    d = time.localtime(time.time() - 86400)  # 从昨天往前找（周六跑=上一交易日为周五）
    while len(dates) < days:
        wd = d.tm_wday
        if wd < 5:  # 周一至周五
            dates.append(time.strftime("%Y-%m-%d", d))
        d = time.localtime(time.mktime(d) - 86400)
    dates.reverse()  # 旧→新

    # ---- 2) 逐日拉涨停池（东财 getTopicZTPool 支持历史日期）+ 板块资金 + 快讯 ----
    day_pools: list[dict] = []
    all_codes: dict = {}  # code -> 最近一次基础信息
    news_week: list = []
    midterm_reports: dict = {}
    sector_flow_week: list = []
    # 周末/节假日涨停池可能为空（无交易），跳过
    for date in dates:
        try:
            raw = http_get(
                "https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989"
                "&dpt=wz.ztzt&Pageindex=0&pagesize=600&sort=fbt%3Aasc&date="
                + date.replace("-", ""),
                force=force,
            )
            data = json.loads(raw)
            pool = (data.get("data") or {}).get("pool") or []
        except Exception:
            pool = []
        if not pool:
            continue  # 非交易日
        day = {
            "date": date,
            "limit_up_count": len(pool),
            "max_boards": max((int(p.get("lbc") or 1) for p in pool), default=0),
            "pool": [
                {
                    "code": p.get("c"),
                    "name": p.get("n"),
                    "board": p.get("lbc", 1),
                    "limit_time": p.get("fbt"),
                    "break_count": p.get("zbc", 0),
                    "seal_amount": p.get("fund", 0),
                    "pct": p.get("pct", 0),
                    "hybk": p.get("hybk", ""),
                }
                for p in pool
            ],
        }
        day_pools.append(day)
        for p in pool:
            code = str(p.get("c") or "")
            if code:
                all_codes.setdefault(
                    code, {"code": code, "name": p.get("n"), "hybk": p.get("hybk", "")}
                )

    if not day_pools:
        return {"error": "最近无交易日数据（涨停池为空）", "dates": dates}

    # ---- 3) 涨幅榜（最近交易日，非涨停强势股）+ 板块资金 + 快讯（并发） ----
    def _g():
        try:
            return fetch_gainers(120, force=force)
        except Exception:
            return []

    def _sf():
        try:
            return fetch_sector_flow(force=force)
        except Exception:
            return []

    def _n():
        try:
            return fetch_news(30, force=force)
        except Exception:
            return []

    def _mr():
        try:
            # 中报披露期专项窗口：覆盖近两周，兼容“中报/半年报/半年度报告”等公告写法。
            return fetch_news_search("中报", force=force, limit=100, days=14)
        except Exception as e:
            return {"error": str(e), "items": [], "matched": 0}

    with ThreadPoolExecutor(max_workers=4) as ex:
        f1 = ex.submit(_g)
        f2 = ex.submit(_sf)
        f3 = ex.submit(_n)
        f4 = ex.submit(_mr)
        gainers_w = f1.result()
        sector_flow_week = f2.result()
        news_week = f3.result()
        midterm_reports = f4.result()
    for g in gainers_w or []:
        code = str(g.get("code") or "")
        if code:
            all_codes.setdefault(
                code,
                {"code": code, "name": g.get("name"), "hybk": g.get("industry", "")},
            )

    # ---- 4) 对候选池并发拉 K 线 + 尾盘，算六维评分与窗口概率 ----
    codes = list(all_codes.keys())
    daily = _batch_daily(codes, force)
    tech_map: dict = {}
    tail_map: dict = {}

    def _pull_tech(code):
        try:
            return code, fetch_kline_analysis(
                code, force=force, bars=daily.get(code, [])
            )
        except Exception:
            return code, None

    def _pull_tail(code):
        try:
            return code, fetch_tail(code)
        except Exception:
            return code, None

    with ThreadPoolExecutor(max_workers=max_workers) as ex:
        for code, tech in ex.map(_pull_tech, codes):
            if tech and not tech.get("error"):
                tech_map[code] = tech
    # 只对预筛靠前的拉尾盘（全部拉太慢）
    short_codes = [c for c in codes if tech_map.get(c)][:80]
    with ThreadPoolExecutor(max_workers=8) as ex:
        for code, tail in ex.map(_pull_tail, short_codes):
            if tail and not tail.get("error"):
                tail_map[code] = tail

    # 大盘环境（涨停家数/趋势/量比，用最近交易日）
    market = {}
    try:
        market = fetch_market_temp(force=force)
    except Exception:
        market = {}
    limit_up_count = float((market or {}).get("limit_up_count") or 0)
    # 缩量判定（上证量比）
    market_vol_ratio = 0.0
    market_above_ma20 = False
    try:
        _sh = fetch_kline_raw("sh000001", days=30)
        if len(_sh) >= 21:
            _vols = [k["volume"] for k in _sh]
            _ma20v = sum(_vols[-21:-1]) / 20
            if _ma20v > 0:
                market_vol_ratio = round(_vols[-1] / _ma20v, 3)
            _closes = [k["close"] for k in _sh]
            _ma20c = sum(_closes[-20:]) / 20
            market_above_ma20 = _closes[-1] > _ma20c
    except Exception:
        pass
    market_shrink = (
        0
        < market_vol_ratio
        < float((cfg.get("thresholds") or {}).get("market_vol_shrink", 0.85))
    )

    # 板块近5日涨幅（用涨停池内个股 chg_5d 中位数近似，按 hybk 分组）
    sector_chg5_map: dict = {}
    hybk_by_code = {c: v.get("hybk", "") for c, v in all_codes.items()}
    chg5_by_sector: dict = {}
    for code, tech in tech_map.items():
        hybk = hybk_by_code.get(code, "")
        if not hybk:
            continue
        chg5 = float(tech.get("chg_5d", 0))
        chg5_by_sector.setdefault(hybk, []).append(chg5)
    for sec, vals in chg5_by_sector.items():
        if len(vals) >= 3:
            vals_sorted = sorted(vals)
            sector_chg5_map[sec] = round(vals_sorted[len(vals_sorted) // 2], 2)

    # ---- 5) 逐只计算六维评分 + 窗口概率，聚合胜率统计 ----
    # 说明：由于免费接口无法回溯历史消息/次日分钟数据，"胜率"用规则引擎自身评分分布做近似：
    #   - 六维综合分（加权）越高的候选，次日窗口上涨概率（base_gap_prob）越高——这是模型内部一致性；
    #   - 各维度信号命中率与平均 base_gap_prob 对比：信号命中组 vs 未命中组，反映该维度信号对概率的贡献度。
    scored_items: list = []
    dim_signal_stats: dict = {}
    for code, info in all_codes.items():
        tech = tech_map.get(code)
        if not tech:
            continue
        m = {
            "code": code,
            "name": info.get("name", ""),
            "pct": tech.get("prev_pct", 0),
            "hybk": info.get("hybk", ""),
            "main_inflow": 0,
            "main_inflow_pct": 0,
            "turnover": 0,
            "vol_ratio": 0,
            "score": 0,
            "reasons": [],
            "flags": {},
            "tail": tail_map.get(code),
            "_limit_up_count": limit_up_count,
            "_limit_source": market.get("pool_source"),
            "_limit_source_time": market.get("pool_source_time"),
            "fund_evidence": None,
            "analysis_date": market.get("analysis_date"),
            "_sector_chg5": sector_chg5_map.get(info.get("hybk", "")),
            "_sector_flow_guard": False,
            "_market_vol_ratio": market_vol_ratio,
            "_market_shrink": market_shrink,
            "_mktcap_bn": 0,
            "_pb": 0,
            "_seesaw": {},
        }
        # 涨幅榜补充资金数据（若有）
        for g in gainers_w or []:
            if str(g.get("code")) == code:
                m["main_inflow"] = g.get("main_inflow", 0)
                m["main_inflow_pct"] = g.get("main_inflow_pct", 0)
                m["fund_evidence"] = g.get("fund_evidence")
                break
        # 用涨停池里的最新连板数
        for day in reversed(day_pools):
            hit = next((p for p in day["pool"] if str(p.get("code")) == code), None)
            if hit:
                m["conn_boards"] = int(hit.get("board") or 1)
                break
        else:
            m["conn_boards"] = int(tech.get("conn_boards", 0) or 0)
        m["tech"] = tech
        try:
            base_prob, base_detail = compute_base_gap_prob(m, tech, cfg, news_week)
            six_dim = compute_six_dim(m, tech, cfg, news_week)
        except Exception:
            continue
        scored_items.append(
            {
                "code": code,
                "name": info.get("name", ""),
                "hybk": info.get("hybk", ""),
                "base_gap_prob": base_prob,
                "base_gap_detail": base_detail,
                "six_dim": six_dim,
                "tech": tech,
                "in_days": [
                    d["date"]
                    for d in day_pools
                    if any(str(p.get("code")) == code for p in d["pool"])
                ],
                "max_board": m.get("conn_boards", 1),
                "main_inflow": m.get("main_inflow"),
                "main_inflow_pct": m.get("main_inflow_pct"),
            }
        )
        # 维度信号胜率聚合（近似：命中该信号的平均概率 vs 全部平均）
        for dim_key, dim in (six_dim or {}).items():
            for h in dim.get("hits", []):
                key = f"{dim_key}:{h.split('(')[0].split('-')[0]}"
                st = dim_signal_stats.setdefault(
                    key, {"count": 0, "sum_prob": 0.0, "samples": []}
                )
                st["count"] += 1
                st["sum_prob"] += base_prob
                if len(st["samples"]) < 5:
                    st["samples"].append(f"{info.get('name', '')}({base_prob}%)")

    # 汇总每维平均分 / 信号命中率
    dim_summary = {}
    for dim_key in SIX_DIM_KEYS:
        vals = [
            it["six_dim"].get(dim_key, {}).get("score", 0)
            for it in scored_items
            if it.get("six_dim")
        ]
        dim_summary[dim_key] = {
            "avg": round(sum(vals) / len(vals), 1) if vals else 0,
            "count": len(vals),
        }
    signal_stats_out = [
        {
            "signal": k,
            "count": v["count"],
            "avg_gap_prob": round(v["sum_prob"] / v["count"], 1),
            "samples": v["samples"],
        }
        for k, v in sorted(
            dim_signal_stats.items(),
            key=lambda x: -x[1]["sum_prob"] / max(x[1]["count"], 1),
        )
    ]
    scored_items.sort(key=lambda x: -x["base_gap_prob"])

    return {
        "range": {
            "start": dates[0],
            "end": dates[-1],
            "days": [d["date"] for d in day_pools],
        },
        "market": {
            "limit_up_count": int(limit_up_count),
            "trend": (market or {}).get("index_trend"),
            "level": (market or {}).get("level"),
            "vol_ratio": market_vol_ratio,
            "shrink": market_shrink,
            "above_ma20": market_above_ma20,
        },
        "day_pools": day_pools,
        "sector_flow": (sector_flow_week or [])[:20],
        "news": (news_week or [])[:15],
        "midterm_reports": {
            "keyword": "中报",
            "matched": int((midterm_reports or {}).get("matched") or 0),
            "items": (midterm_reports or {}).get("items") or [],
            "source_stats": (midterm_reports or {}).get("source_stats") or {},
            "source_errors": (midterm_reports or {}).get("source_errors") or [],
            "fetched_at": (midterm_reports or {}).get("fetched_at") or "",
        },
        "candidate_count": len(scored_items),
        "over70_count": sum(1 for it in scored_items if it["base_gap_prob"] > 70),
        "top_candidates": scored_items[:30],  # 概率最高的 30 只（供 AI 分析特征）
        "dim_summary": dim_summary,  # 六维平均分（本周候选整体画像）
        "signal_stats": signal_stats_out[:40],  # 信号胜率表（命中该信号的候选平均概率）
        "elapsed_ms": round((time.time() - t0) * 1000),
        "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


COMMANDS = {
    "market-temp": lambda a: fetch_market_temp(),
    "limitup": lambda a: fetch_market_temp(),
    "sector-flow": lambda a: fetch_sector_flow(),
    "gainers": lambda a: fetch_gainers(30),
    "sector-dict": lambda a: fetch_sector_dict(),
    "pool-analyze": lambda a: analyze_pool(a) if a else {"error": "需要板块名列表"},
    "kline": lambda a: fetch_kline_analysis(a[0]) if a else {"error": "需要股票代码"},
    "tail": lambda a: fetch_tail(a[0]) if a else {"error": "需要股票代码"},
    "quote": lambda a: fetch_quote(a[0]) if a else {"error": "需要股票代码"},
    "window": lambda a: (
        fetch_minute_window(a[0], date=a[1] if len(a) > 1 else None)
        if a
        else {"error": "需要股票代码"}
    ),
    "news": lambda a: fetch_news(25),
    "all": lambda a: fetch_all(),
    "week-analyze": lambda a: fetch_week_analyze(force="-f" in a or "--force" in a),
    "premarket": lambda a: fetch_premarket_all(force="-f" in a or "--force" in a),
    "premarket-intel": lambda a: fetch_premarket_intel(
        force="-f" in a or "--force" in a
    ),
}


def main():
    if len(sys.argv) < 2:
        print(
            json.dumps(
                {
                    "error": "用法: gap-up-data <命令> [参数]",
                    "commands": list(COMMANDS),
                },
                ensure_ascii=False,
            )
        )
        return
    cmd = sys.argv[1].lstrip("-")
    args = sys.argv[2:]
    fn = COMMANDS.get(cmd)
    if not fn:
        print(
            json.dumps(
                {"error": f"未知命令 {cmd}", "commands": list(COMMANDS)},
                ensure_ascii=False,
            )
        )
        return
    try:
        out = fn(args)
        print(json.dumps(out, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"error": f"{cmd} 执行失败: {e}"}, ensure_ascii=False))


# =====================================================================
# 开盘前分析（Premarket）数据抓取
# 场景：早上 8:00-9:20 开盘前。数据 = 昨日A股收盘快照 + 隔夜美股/中概 + 隔夜消息 + 隔夜公告 + 港股收盘
# 数据源（均为免费公开接口，沙盒实测可用）：
#   - 腾讯行情 qt.gtimg.cn   : 美股指数/美股个股/中概股/港股指数（usXXX / hkXXX）
#   - 新浪 7x24 快讯          : 隔夜（昨日15:00后→今晨）消息流
#   - 东财公告接口             : 隔夜公司公告（业绩/定增/回购/增持等）
#   - 东财涨停池/板块资金/涨幅榜（复用 fetch_market_temp / fetch_sector_flow / fetch_gainers）
# =====================================================================

# 关注的美股科技/半导体龙头（映射 A 股板块）— 腾讯代码
US_TECH_WATCH = [
    ("usNVDA", "英伟达", "AI芯片/算力"),
    ("usAVGO", "博通", "AI芯片/CPO"),
    ("usTSM", "台积电", "半导体代工"),
    ("usAMD", "AMD", "AI芯片"),
    ("usMU", "美光", "存储/HBM"),
    ("usSMCI", "超微电脑", "AI服务器"),
    ("usINTC", "英特尔", "半导体"),
    ("usARM", "ARM", "AI芯片IP"),
    ("usASML", "阿斯麦", "半导体设备"),
    ("usQCOM", "高通", "芯片/手机"),
    ("usAAPL", "苹果", "苹果产业链"),
    ("usMSFT", "微软", "AI应用/云"),
    ("usGOOG", "谷歌", "AI应用"),
    ("usMETA", "Meta", "AI应用/元宇宙"),
    ("usAMZN", "亚马逊", "云/AI"),
    ("usTSLA", "特斯拉", "新能源车/机器人"),
    ("usORCL", "甲骨文", "AI云/算力"),
    ("usPLTR", "Palantir", "AI软件"),
    ("usCRWD", "CrowdStrike", "网络安全"),
    ("usADBE", "Adobe", "AI应用"),
    ("usNFLX", "奈飞", "流媒体"),
    ("usCOIN", "Coinbase", "加密货币/金融科技"),
]
# 关注的中概股（映射 A 股板块）— 腾讯代码
US_CN_WATCH = [
    ("usBABA", "阿里巴巴", "电商/AI云"),
    ("usJD", "京东", "电商/物流"),
    ("usPDD", "拼多多", "电商"),
    ("usBIDU", "百度", "AI大模型/自动驾驶"),
    ("usNIO", "蔚来", "新能源车"),
    ("usLI", "理想汽车", "新能源车"),
    ("usXPEV", "小鹏汽车", "新能源车/机器人"),
    ("usNTES", "网易", "游戏"),
    ("usTME", "腾讯音乐", "文娱"),
    ("usBILI", "哔哩哔哩", "文娱/游戏"),
    ("usBEKE", "贝壳", "地产链"),
    ("usFUTU", "富途", "金融科技/券商"),
    ("usWB", "微博", "文娱/社交"),
    ("usTAL", "好未来", "教育"),
    ("usNIO", "蔚来", "新能源车"),
]
# 港股关注（映射 A 股板块）— 腾讯代码（hk + 5 位代码，腾讯规范：5位代码直接 hk 前缀）
HK_WATCH = [
    ("hk00700", "腾讯控股", "互联网/AI"),
    ("hk09988", "阿里巴巴-W", "电商/AI云"),
    ("hk01810", "小米集团-W", "消费电子/汽车"),
    ("hk03690", "美团-W", "本地生活"),
    ("hk09618", "京东集团-SW", "电商/物流"),
    ("hk01024", "快手-W", "短视频/AI"),
    ("hk09888", "百度集团-SW", "AI大模型"),
    ("hk02015", "理想汽车-W", "新能源车"),
    ("hk09868", "小鹏汽车-W", "新能源车"),
    ("hk01810", "小米集团-W", "消费电子"),
]


def _parse_tx_fields(code: str, line: str) -> dict | None:
    """解析腾讯行情一行：v_usNVDA=\"...\" → dict；失败返回 None（该代码可能停牌/无数据）"""
    if "=" not in line:
        return None
    key = line.split("=", 1)[0].strip().split("_")[-1].lower()
    # 去掉 us/hk 市场前缀：usNVDA→nvda、hkHSI→hsi（与 WATCH 列表 code 前缀无关，统一小写比较）
    if key.startswith(("us", "hk")) and len(key) > 2:
        key = key[2:]
    fields = line.split("=", 1)[1].strip().strip('"').split("~")
    if len(fields) < 33 or not fields[1]:
        return None
    try:
        return {
            "symbol": key,
            "name": fields[1],
            "last": _num(fields[3]),
            "change": _num(fields[31]),
            "pct": _num(fields[32]),
            "high": _num(fields[33]),
            "low": _num(fields[34]),
            "prev_close": _num(fields[4]),
            "time": fields[30],
            "raw": None,
        }
    except Exception:
        return None


def fetch_us_indexes(force: bool = False) -> list:
    """美股三大指数收盘（腾讯）"""
    out = []
    try:
        raw = http_get(
            "https://qt.gtimg.cn/q=usDJI,usIXIC,usINX,usNDX", decode="gbk", force=force
        )
        for line in raw.strip().split(";"):
            d = _parse_tx_fields("us", line)
            if d:
                out.append(d)
    except Exception as e:
        out = [{"error": f"美股指数抓取失败: {e}"}]
    if out and not any("error" in x for x in out):
        LAST_GOOD["premarket_us_indexes"] = out
    else:
        prev = LAST_GOOD.get("premarket_us_indexes")
        if prev:
            return prev
    return out


def fetch_us_watch(force: bool = False) -> dict:
    """美股科技龙头 + 中概股收盘（腾讯），带 A 股映射板块"""
    codes = [c for c, _, _ in US_TECH_WATCH + US_CN_WATCH]
    out = {"tech": [], "cn": [], "big_movers": []}
    try:
        raw = http_get(
            "https://qt.gtimg.cn/q=" + ",".join(codes), decode="gbk", force=force
        )
        parsed: dict[str, dict] = {}
        for line in raw.strip().split(";"):
            d = _parse_tx_fields("us", line)
            if d:
                parsed[d["symbol"]] = d
        for code, name, sector in US_TECH_WATCH:
            d = parsed.get(code[2:].lower())
            if d:
                out["tech"].append({**d, "cn_sector": sector})
        for code, name, sector in US_CN_WATCH:
            d = parsed.get(code[2:].lower())
            if d:
                out["cn"].append({**d, "cn_sector": sector})
        # 隔夜大涨/大跌榜（供映射 A 股板块）
        all_us = out["tech"] + out["cn"]
        if all_us:
            big_up = [x for x in all_us if x["pct"] >= 3.0]
            big_dn = [x for x in all_us if x["pct"] <= -3.0]
            big_up.sort(key=lambda x: -x["pct"])
            big_dn.sort(key=lambda x: x["pct"])
            out["big_movers"] = big_up[:8] + big_dn[:8]
    except Exception as e:
        return {"error": f"美股个股抓取失败: {e}"}
    if out["tech"] or out["cn"]:
        LAST_GOOD["premarket_us_watch"] = out
    else:
        prev = LAST_GOOD.get("premarket_us_watch")
        if prev:
            return prev
    return out


def fetch_hk_close(force: bool = False) -> dict:
    """港股收盘（恒指/国企指数 + 关注个股）"""
    out = {"indexes": [], "stocks": []}
    try:
        raw = http_get(
            "https://qt.gtimg.cn/q=hkHSI,hkHSCEI,"
            + ",".join([c for c, _, _ in HK_WATCH]),
            decode="gbk",
            force=force,
        )
        parsed: dict[str, dict] = {}
        for line in raw.strip().split(";"):
            if "=" not in line:
                continue
            d = _parse_tx_fields("hk", line)
            if d:
                parsed[d["symbol"]] = d
        if "hsi" in parsed:
            out["indexes"].append({"name": "恒生指数", **parsed["hsi"]})
        if "hscei" in parsed:
            out["indexes"].append({"name": "国企指数", **parsed["hscei"]})
        for code, name, sector in HK_WATCH:
            d = parsed.get(code[2:].lower())
            if d:
                out["stocks"].append({**d, "cn_sector": sector})
    except Exception as e:
        out["error"] = f"港股抓取失败: {e}"
    if out["indexes"] or out["stocks"]:
        LAST_GOOD["premarket_hk"] = out
    else:
        prev = LAST_GOOD.get("premarket_hk")
        if prev:
            return prev
    return out


# 公告关键词 → 利好/利空倾向 + 重要度
ANNO_GOOD_KEYWORDS = [
    "业绩预增",
    "预增",
    "扭亏",
    "净利润增长",
    "同比上升",
    "回购",
    "增持",
    "中标",
    "签订合同",
    "战略合作",
    "获得专利",
    "获得证书",
    "分红",
    "高送转",
    "拟收购",
    "重大合同",
    "业绩快报",
    "预盈",
    "订单",
    "供货",
    "重组",
    "股权激励",
    "回购注销",
]
ANNO_BAD_KEYWORDS = [
    "业绩预减",
    "预减",
    "预亏",
    "亏损",
    "同比下降",
    "下滑",
    "减持",
    "立案",
    "处罚",
    "警示",
    "退市",
    "风险提示",
    "诉讼",
    "冻结",
    "质押比例",
    "商誉减值",
    "计提减值",
    "终止重组",
    "问询函",
]
ANNO_IMPORTANT_KEYWORDS = [
    "业绩预增",
    "预增",
    "预盈",
    "预减",
    "预亏",
    "亏损",
    "回购",
    "增持",
    "减持",
    "中标",
    "重大合同",
    "重组",
    "收购",
    "立案",
    "退市",
    "高送转",
    "分红",
    "扭亏",
]
# 重大公司事件：覆盖国内公告、海外龙头财报/指引/订单/技术进展；事件识别与方向判断分离。
MAJOR_COMPANY_EVENT_KEYWORDS = [
    # 中文业绩与财务
    "财报",
    "年报",
    "半年报",
    "半年度报告",
    "半年度业绩",
    "中报",
    "季报",
    "业绩预告",
    "业绩快报",
    "业绩超预期",
    "业绩大超预期",
    "营收增长",
    "营业收入",
    "净利润",
    "归母净利润",
    "每股收益",
    "EPS",
    "盈利预警",
    "盈利警告",
    "业绩指引",
    "全年指引",
    "营收指引",
    "毛利率",
    "自由现金流",
    "资本开支",
    "电话会",
    # 中文订单、客户与产品技术
    "大额订单",
    "订单增长",
    "订单增加",
    "重大合同",
    "签订合同",
    "中标",
    "预中标",
    "框架协议",
    "供货协议",
    "客户定点",
    "定点项目",
    "在手订单",
    "合同负债",
    "交付",
    "出货",
    "排产",
    "新产品",
    "新品发布",
    "量产",
    "送样",
    "客户验证",
    "完成验证",
    "认证通过",
    "技术突破",
    "芯片流片",
    "先进封装",
    "产能扩充",
    "良率提升",
    "专利授权",
    "临床进展",
    "获批上市",
    # 海外英文财报、订单、产品事件
    "earnings",
    "revenue",
    "net income",
    "operating profit",
    "free cash flow",
    "EPS",
    "guidance",
    "outlook",
    "forecast",
    "beat",
    "miss",
    "profit warning",
    "raised guidance",
    "cut guidance",
    "backlog",
    "order growth",
    "purchase order",
    "contract win",
    "design win",
    "shipment",
    "delivery",
    "production ramp",
    "mass production",
    "product launch",
    "customer qualification",
    "technology breakthrough",
    "AI accelerator",
    "data center",
    "GPU",
    "ASIC",
    "HBM",
    "Blackwell",
    "Vera Rubin",
    "Rubin",
]
MAJOR_COMPANY_BAD_KEYWORDS = [
    "业绩不及预期",
    "低于预期",
    "业绩预减",
    "预亏",
    "亏损扩大",
    "营收下滑",
    "利润下滑",
    "指引下调",
    "毛利率下降",
    "订单减少",
    "需求疲软",
    "暂停回购",
    "盈利预警",
    "盈利警告",
    "earnings miss",
    "revenue decline",
    "profit warning",
    "guidance cut",
    "outlook cut",
    "weak demand",
    "order decline",
    "backlog decline",
    "暂停生产",
    "召回",
    "监管调查",
    "临床失败",
]
# 国内/海外上市公司或产品 → A 股受影响方向。仅输出产业链主题，不凭空生成具体代码。
GLOBAL_EVENT_SECTOR_MAP = [
    (
        (
            "英伟达",
            "NVIDIA",
            "NVDA",
            "黄仁勋",
            "Blackwell",
            "Vera Rubin",
            "Rubin",
            "AI accelerator",
        ),
        ["AI芯片/算力", "半导体", "CPO/光模块", "服务器", "PCB", "半导体设备"],
    ),
    (
        ("博通", "Broadcom", "AVGO", "Tomahawk", "Jericho"),
        ["AI芯片/CPO", "交换机", "ASIC", "半导体"],
    ),
    (("AMD", "超威半导体", "MI300", "MI350"), ["AI芯片/算力", "服务器", "半导体"]),
    (("英特尔", "Intel", "INTC", "Gaudi", "Xeon"), ["服务器", "半导体", "先进封装"]),
    (("高通", "Qualcomm", "QCOM", "骁龙"), ["手机芯片", "消费电子", "汽车电子"]),
    (("迈威尔", "Marvell", "MRVL"), ["CPO/光模块", "交换机", "ASIC"]),
    (
        ("美光", "Micron", "MU", "HBM", "DRAM", "NAND"),
        ["存储/HBM", "半导体", "半导体设备"],
    ),
    (
        ("三星", "Samsung", "SK海力士", "SK Hynix", "Hynix"),
        ["存储/HBM", "半导体", "消费电子"],
    ),
    (("台积电", "TSMC", "TSM", "先进制程"), ["半导体代工", "半导体设备", "半导体材料"]),
    (
        ("ASML", "阿斯麦", "Applied Materials", "应用材料", "Lam Research", "泛林"),
        ["光刻机", "半导体设备", "半导体材料"],
    ),
    (("亚马逊云", "Amazon", "AWS"), ["云计算", "AI算力", "服务器"]),
    (
        ("微软", "Microsoft", "MSFT", "Azure", "Copilot"),
        ["AI应用/云", "云计算", "软件"],
    ),
    (
        ("谷歌", "Google", "Alphabet", "GOOGL", "Gemini"),
        ["AI应用/云", "云计算", "软件"],
    ),
    (("Meta", "脸书", "Llama"), ["AI应用", "云计算", "服务器"]),
    (("苹果", "Apple", "AAPL", "iPhone", "Vision Pro"), ["苹果产业链", "消费电子"]),
    (("特斯拉", "Tesla", "TSLA", "Optimus", "FSD"), ["新能源车", "机器人", "汽车电子"]),
    (
        ("台达", "Delta Electronics", "鸿海", "Foxconn"),
        ["服务器", "AI算力", "消费电子"],
    ),
    (("宁德时代", "CATL", "动力电池"), ["锂电池", "新能源车", "储能"]),
    (("比亚迪", "BYD", "新能源车"), ["新能源车", "汽车电子", "锂电池"]),
]


def _event_meta(
    text: str, stocks: list | None = None, sectors: list | None = None
) -> dict:
    text = str(text or "")
    low = text.lower()
    good = [
        "业绩预增",
        "预增",
        "预盈",
        "扭亏",
        "净利润增长",
        "同比上升",
        "同比增加",
        "营收增长",
        "超预期",
        "指引上调",
        "raised guidance",
        "beat",
        "需求增长",
        "订单增长",
        "订单增加",
        "回购",
        "增持",
        "中标",
        "预中标",
        "重大合同",
        "客户定点",
        "design win",
        "全面投产",
        "量产",
        "大规模出货",
        "shipment",
        "production ramp",
        "部署",
        "技术突破",
        "毛利率提升",
    ]
    bad = ANNO_BAD_KEYWORDS + MAJOR_COMPANY_BAD_KEYWORDS
    score = sum(1 for k in good if k.lower() in low) - sum(
        1 for k in bad if k.lower() in low
    )
    evidence = [
        k
        for k in MAJOR_COMPANY_EVENT_KEYWORDS
        if (
            re.search(k, text, re.I)
            if any(c in k for c in ".*[]()")
            else k.lower() in low
        )
    ]
    major = bool(evidence)
    impact = []
    matched_entities = []
    for needles, mapped in GLOBAL_EVENT_SECTOR_MAP:
        found = [n for n in needles if n.lower() in low]
        if found:
            matched_entities.extend(found)
            impact.extend(mapped)
    impact = list(dict.fromkeys(impact))
    if any(
        k.lower() in low
        for k in [
            "财报",
            "年报",
            "半年报",
            "半年度报告",
            "半年度业绩",
            "中报",
            "季报",
            "业绩",
            "营收",
            "净利润",
            "eps",
            "earnings",
            "revenue",
            "guidance",
            "outlook",
            "forecast",
        ]
    ):
        event_type = "公司财报/业绩"
    elif any(
        k.lower() in low
        for k in [
            "订单",
            "中标",
            "合同",
            "定点",
            "backlog",
            "design win",
            "shipment",
            "delivery",
            "交付",
        ]
    ):
        event_type = "公司订单/合同"
    elif any(
        k.lower() in low
        for k in [
            "技术",
            "产品",
            "量产",
            "验证",
            "认证",
            "芯片",
            "投产",
            "product launch",
            "qualification",
            "technology",
        ]
    ):
        event_type = "公司技术/产品"
    else:
        event_type = "公司重大事件" if major else ""
    return {
        "is_major": major,
        "event_type": event_type,
        "tone": "利好" if score > 0 else ("利空" if score < 0 else "中性"),
        "importance": 5 if major else (3 if score else 1),
        "impact_sectors": impact,
        "impact_stocks": list(dict.fromkeys(stocks or []))[:8],
        "company_entities": list(dict.fromkeys(matched_entities))[:8],
        "evidence_terms": evidence[:12],
    }


def _enrich_news_item(item: dict) -> dict:
    if not isinstance(item, dict) or item.get("error"):
        return item
    text = " ".join(
        str(item.get(k) or "") for k in ("title", "text", "summary", "name")
    )
    related_stocks = (
        item.get("stocks")
        or item.get("codes")
        or ([item.get("code")] if item.get("code") else [])
    )
    meta = _event_meta(
        text, related_stocks, item.get("sectors") or item.get("impact_sectors")
    )
    item.update(meta)
    if meta.get("impact_sectors"):
        item["mapped_sectors"] = list(
            dict.fromkeys((item.get("mapped_sectors") or []) + meta["impact_sectors"])
        )
    item.setdefault(
        "published_at",
        item.get("display_time")
        or ((item.get("date") or "") + " " + (item.get("time") or "")),
    )
    return item


def _build_major_events(results: dict) -> list:
    events, seen = [], set()
    for source_key in (
        "em_fast_news",
        "overnight_news",
        "sina_roll_news",
        "announcements",
    ):
        for raw in results.get(source_key) or []:
            if not isinstance(raw, dict) or raw.get("error"):
                continue
            item = _enrich_news_item(raw)
            text = str(
                item.get("title") or item.get("text") or item.get("name") or ""
            ).strip()
            if not item.get("is_major") or not text:
                continue
            key = text[:140]
            if key in seen:
                continue
            seen.add(key)
            events.append(
                {
                    "event_type": item.get("event_type"),
                    "direction": item.get("tone"),
                    "importance": item.get("importance", 5),
                    "source": item.get("source") or source_key,
                    "date": item.get("date", ""),
                    "time": item.get("time") or item.get("display_time", ""),
                    "title": text[:220],
                    "stocks": item.get("stocks")
                    or item.get("codes")
                    or item.get("impact_stocks")
                    or [],
                    "impact_sectors": item.get("impact_sectors")
                    or item.get("mapped_sectors")
                    or [],
                    "company_entities": item.get("company_entities") or [],
                    "evidence_terms": item.get("evidence_terms") or [],
                }
            )
    events.sort(
        key=lambda x: (
            int(x.get("importance") or 0),
            str(x.get("date") or ""),
            str(x.get("time") or ""),
            str(x.get("title") or ""),
        ),
        reverse=True,
    )
    return events[:20]


def fetch_news_search(
    keyword: str, force: bool = False, limit: int = 40, days: int = 5
) -> dict:
    """多源消息搜索：东财7x24、新浪7x24、新浪滚动、东财公告。
    关键词同时匹配标题/正文、股票代码/简称、公告多关联代码，并统一事件标签后去重。
    返回 items、source_stats、source_errors，明确哪些来源实际可用。"""
    t0 = time.time()
    kw = (keyword or "").strip()
    time.time() - days * 86400
    source_stats, source_errors = {}, []

    def normalize(raw: dict, source_key: str) -> dict | None:
        if not isinstance(raw, dict) or raw.get("error"):
            return None
        item = _enrich_news_item(dict(raw))
        text = " ".join(
            str(item.get(k) or "")
            for k in ("title", "text", "summary", "name", "names", "category")
        )
        # 用户输入“中报/半年报”时展开为公告常用写法，避免“半年度报告”漏检。
        aliases = {
            "中报": ["中报", "半年报", "半年度报告", "半年度业绩", "半年度业绩说明会"],
            "半年报": [
                "中报",
                "半年报",
                "半年度报告",
                "半年度业绩",
                "半年度业绩说明会",
            ],
        }
        query_terms = aliases.get(kw.casefold(), [kw])
        fields = [
            str(item.get("code") or ""),
            *(str(x) for x in (item.get("codes") or [])),
            str(item.get("name") or ""),
            *(str(x) for x in (item.get("names") or [])),
        ]
        matched = []
        if kw:
            if any(term.casefold() in text.casefold() for term in query_terms):
                matched.append("文本/公司")
            if any(kw.casefold() == x.casefold() for x in fields if x):
                matched.append("关联股票")
            if any(
                kw.casefold() in str(x).casefold()
                for x in (item.get("company_entities") or [])
            ):
                matched.append("公司实体")
            if any(
                kw.casefold() in str(x).casefold()
                for x in (
                    item.get("mapped_sectors") or item.get("impact_sectors") or []
                )
            ):
                matched.append("产业链映射")
        else:
            matched.append("全部")
        if not matched:
            return None
        item["source"] = item.get("source") or source_key
        item["matched_by"] = list(dict.fromkeys(matched))
        item["source_key"] = source_key
        item.setdefault(
            "published_at",
            item.get("display_time")
            or ((item.get("date") or "") + " " + (item.get("time") or "")),
        )
        return item

    def collect(name: str, fn, *args):
        try:
            rows = fn(*args)
            source_stats[name] = {
                "available": not (
                    isinstance(rows, list)
                    and any(x.get("error") for x in rows if isinstance(x, dict))
                ),
                "scanned": len(rows or []) if isinstance(rows, list) else 0,
                "matched": 0,
            }
            return rows or []
        except Exception as e:
            source_stats[name] = {"available": False, "scanned": 0, "matched": 0}
            source_errors.append(f"{name}: {e}")
            return []

    raw_sources = {}
    with ThreadPoolExecutor(max_workers=4) as ex:
        jobs = {
            "eastmoney_7x24": ex.submit(
                collect,
                "eastmoney_7x24",
                fetch_em_fast_news,
                force,
                max(limit * 2, 80),
                max(days, 2),
            ),
            "sina_724": ex.submit(
                collect, "sina_724", fetch_overnight_news, force, max(limit * 2, 80)
            ),
            "sina_roll": ex.submit(
                collect,
                "sina_roll",
                fetch_sina_roll_news,
                force,
                max(limit * 2, 80),
                max(days, 2),
            ),
            "eastmoney_ann": ex.submit(
                collect,
                "eastmoney_ann",
                fetch_announcements,
                max(limit * 2, 80),
                force,
                max(days, 7),
            ),
        }
        for name, job in jobs.items():
            raw_sources[name] = job.result()

    candidates = []
    for source_key, rows in raw_sources.items():
        for raw in rows:
            item = normalize(raw, source_key)
            if item:
                candidates.append(item)
    # 以来源+时间+标题去重，同一新闻在多个来源出现时优先保留重大度更高者。
    dedup = {}
    for item in candidates:
        key = re.sub(r"\\s+", "", str(item.get("title") or item.get("text") or ""))[
            :180
        ].casefold()
        if not key:
            continue
        old = dedup.get(key)
        if old is None or (
            int(item.get("importance") or 0),
            str(item.get("published_at") or ""),
        ) > (int(old.get("importance") or 0), str(old.get("published_at") or "")):
            dedup[key] = item
    good = list(dedup.values())
    good.sort(
        key=lambda x: (
            int(bool(x.get("is_major"))),
            int(x.get("importance") or 0),
            str(x.get("published_at") or ""),
            str(x.get("source") or ""),
            str(x.get("title") or ""),
        ),
        reverse=True,
    )
    for item in good:
        source_stats.setdefault(item.get("source_key", "unknown"), {}).setdefault(
            "matched", 0
        )
        source_stats[item.get("source_key", "unknown")]["matched"] += 1
    good = good[:limit]
    if good:
        LAST_GOOD["news_search_" + kw] = good
    elif source_errors:
        good = LAST_GOOD.get("news_search_" + kw, [])
    return {
        "keyword": kw,
        "matched": len(good),
        "total": sum(x.get("scanned", 0) for x in source_stats.values()),
        "items": good,
        "source_stats": source_stats,
        "source_errors": source_errors,
        "sources": list(source_stats),
        "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "elapsed_ms": round((time.time() - t0) * 1000),
    }


def _anno_tone(title: str) -> tuple[str, int]:
    """统一消息分类：重大公司财报/指引/订单事件固定提升到重要度 5。"""
    meta = _event_meta(title)
    if meta["is_major"]:
        return meta["tone"], 5
    score = 0
    for k in ANNO_GOOD_KEYWORDS:
        if k in title:
            score += 1
    for k in ANNO_BAD_KEYWORDS:
        if k in title:
            score -= 1
    importance = 2 if any(k in title for k in ANNO_IMPORTANT_KEYWORDS) else 1
    if score > 0:
        return "利好", max(importance, 3)
    if score < 0:
        return "利空", max(importance, 3)
    return "中性", importance


def _previous_close_cutoff() -> float:
    """返回最近一个周末/工作日收盘后的起点；避免周一漏掉周五晚间公司消息。"""
    now = time.localtime()
    # 周一回看周五，周日回看周五，其余工作日回看前一日；节假日由来源时间过滤和多页覆盖兜底。
    days_back = 3 if now.tm_wday == 0 else (2 if now.tm_wday == 6 else 1)
    prev = time.time() - days_back * 86400
    p = time.localtime(prev)
    return time.mktime(
        (p.tm_year, p.tm_mon, p.tm_mday, 15, 0, 0, p.tm_wday, p.tm_yday, p.tm_isdst)
    )


def fetch_announcements(limit: int = 30, force: bool = False, days: int = 1) -> list:
    """公司公告：分页、按最近 days 天过滤、保留多关联公司，标注业绩/订单/技术事件。"""
    out, seen = [], set()
    cutoff = (
        time.time() - max(1, int(days)) * 86400
        if int(days) > 1
        else _previous_close_cutoff()
    )
    try:
        page_size = 50
        for page in range(1, 5):
            raw = http_get(
                "https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=%d&page_index=%d"
                "&ann_type=A&client_source=web&f_node=0&s_node=0" % (page_size, page),
                headers={"Referer": "https://data.eastmoney.com/"},
                force=force,
            )
            data = json.loads(raw)
            items = (data.get("data") or {}).get("list") or []
            if not items:
                break
            old_page = True
            for it in items:
                title = it.get("title") or it.get("title_ch") or ""
                display = it.get("display_time") or ""
                ts = 0.0
                try:
                    ts = time.mktime(time.strptime(display[:19], "%Y-%m-%d %H:%M:%S"))
                except Exception:
                    pass
                if ts >= cutoff or not ts:
                    old_page = False
                if ts and ts < cutoff:
                    continue
                codes = it.get("codes") or []
                code_list = [
                    str(c.get("stock_code") or "") for c in codes if c.get("stock_code")
                ]
                names = [
                    str(c.get("short_name") or "") for c in codes if c.get("short_name")
                ]
                key = (title.strip(), display, tuple(code_list))
                if not title or key in seen:
                    continue
                seen.add(key)
                columns = it.get("columns") or []
                cat = columns[0].get("column_name", "") if columns else ""
                meta = _event_meta(title, code_list, [cat])
                tone, imp = _anno_tone(title)
                out.append(
                    {
                        "source": "东财公告",
                        "code": code_list[0] if code_list else "",
                        "codes": code_list[:12],
                        "name": names[0] if names else "",
                        "names": names[:12],
                        "title": title[:160],
                        "text": title[:300],
                        "category": cat,
                        "tone": meta.get("tone", tone),
                        "importance": max(imp, int(meta.get("importance", 1))),
                        "time": display[:16],
                        "date": display[:10],
                        **meta,
                    }
                )
                if len(out) >= limit:
                    break
            if len(out) >= limit or old_page:
                break
        out.sort(
            key=lambda x: (x.get("time") or "", x.get("title") or ""), reverse=True
        )
        out = out[:limit]
    except Exception as e:
        out = [{"error": f"公告抓取失败: {e}"}]
    if out and not any("error" in x for x in out):
        LAST_GOOD["premarket_ann"] = out
    else:
        prev = LAST_GOOD.get("premarket_ann")
        if prev:
            return prev
    return out


def fetch_overnight_news(force: bool = False, limit: int = 60) -> dict:
    """隔夜消息：昨日 15:00 收盘后 → 今晨的快讯（新浪 7x24，分页拉取，按时间过滤）"""
    out = []
    today = _today_str()
    # 昨收 15:00（考虑周末：周五收盘后的隔夜消息到周一开盘前，跨 3 天）
    yesterday = time.strftime("%Y-%m-%d", time.localtime(time.time() - 86400))
    try:
        # 拉 2 页（每页 50），覆盖足够长的隔夜窗口
        for page in (1, 2):
            raw = http_get(
                "https://zhibo.sina.com.cn/api/zhibo/feed?page=%d&page_size=50&zhibo_id=152"
                "&tag_id=0&dire=f&dpc=1" % page,
                force=force,
            )
            data = json.loads(raw)
            items = (
                ((data.get("result") or {}).get("data") or {}).get("feed") or {}
            ).get("list") or []
            for it in items:
                t = it.get("create_time") or ""
                rich = it.get("rich_text") or it.get("text") or ""
                text = re.sub(r"<[^>]+>", "", rich).strip()
                if not text:
                    continue
                # 过滤：只看昨日/今日的快讯（隔夜窗口）
                day = t[:10]
                if day != today and day != yesterday:
                    continue
                # 去掉 09:30-15:00 交易时段的快讯（要的是收盘后→开盘前）
                hm = t[11:16] if len(t) >= 16 else ""
                if day == today and hm and "09:30" <= hm <= "15:00":
                    continue
                out.append(
                    {
                        "time": hm,
                        "date": day,
                        "text": text[:300],
                        "tag": (it.get("tag") or [{}])[0].get("name", "")
                        if it.get("tag")
                        else "",
                    }
                )
            if len(out) >= limit:
                break
        out = out[:limit]
    except Exception as e:
        out = [{"error": f"隔夜快讯抓取失败: {e}"}]
    if out and not any("error" in x for x in out):
        LAST_GOOD["premarket_news"] = out
    else:
        prev = LAST_GOOD.get("premarket_news")
        if prev:
            return prev
    return out


def fetch_premarket_all(force: bool = False) -> dict:
    """开盘前一次拉全（并发）：美股+中概+港股+公告+隔夜快讯+昨日A股收盘快照"""
    t0 = time.time()
    results: dict = {}
    with ThreadPoolExecutor(max_workers=12) as ex:
        f1 = ex.submit(fetch_us_indexes, force)
        f2 = ex.submit(fetch_us_watch, force)
        f3 = ex.submit(fetch_hk_close, force)
        f4 = ex.submit(fetch_announcements, 40, force)
        f5 = ex.submit(fetch_overnight_news, force, 80)
        f6 = ex.submit(fetch_market_temp, force)  # 昨日涨停池/连板/指数趋势
        f7 = ex.submit(fetch_sector_flow, force)  # 昨日板块资金
        f8 = ex.submit(fetch_gainers, 40, force)  # 昨日涨幅榜
        f9 = ex.submit(fetch_northbound_flow, force)  # 2026-09-11 北向资金
        f10 = ex.submit(fetch_dragon_tiger, force)  # 2026-09-11 龙虎榜
        f11 = ex.submit(fetch_commodities, force)  # 2026-09-11 商品期货/美债/美元
        f12 = ex.submit(fetch_concept_flow, force)  # 2026-09-11 概念板块资金流
        results["us_indexes"] = f1.result()
        results["us_watch"] = f2.result()
        results["hk_close"] = f3.result()
        results["announcements"] = f4.result()
        results["overnight_news"] = f5.result()
        results["a_prev_close"] = {
            "market": f6.result(),
            "sector_flow": f7.result(),
            "gainers": f8.result(),
        }
        results["northbound"] = f9.result()  # 2026-09-11 北向资金
        results["dragon_tiger"] = f10.result()  # 2026-09-11 龙虎榜
        results["commodities"] = f11.result()  # 2026-09-11 商品期货
        results["concept_flow"] = f12.result()  # 2026-09-11 概念板块资金流
    results["elapsed_ms"] = round((time.time() - t0) * 1000)
    results["fetched_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    return results


# =====================================================================
# 利好利空全景分析（Premarket Intel）多源消息池
# 数据源（免费公开接口，沙盒实测可用）：
#   - 东财 7x24 全球财经快讯 np-weblist.eastmoney.com : 实时快讯，带关联股票/板块代码（最新）
#   - 新浪 7x24 快讯 zhibo.sina.com.cn                 : 隔夜窗口（昨日15:00后→今晨）
#   - 新浪财经滚动 feed.mix.sina.com.cn                : 综合财经新闻（政策/宏观/产业）
#   - 东财公告（复用 fetch_announcements）              : 隔夜公司公告
#   - 美股/中概/港股收盘 + 昨日A股盘面（复用 premarket 数据）
# 说明：财联社电报有 CloudWAF 拦截、同花顺快讯 Nginx forbidden，无法直连（来源受限如实呈现）
# =====================================================================


def fetch_em_fast_news(force: bool = False, limit: int = 60, days: int = 2) -> list:
    """东财 7x24 全球财经快讯：带关联股票代码/板块代码，翻页覆盖隔夜窗口（返回按时间倒序）"""
    out = []
    seen = set()
    try:
        sort_end = ""
        pages = 0
        _today_str()
        cutoff_ts = time.time() - days * 86400
        while len(out) < limit and pages < 6:
            url = (
                "https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724"
                "&fastColumn=102&sortEnd=%s&pageSize=50&req_trace=%d"
                % (sort_end, int(time.time() * 1000) % 1000000)
            )
            raw = http_get(
                url, headers={"Referer": "https://kuaixun.eastmoney.com/"}, force=force
            )
            data = json.loads(raw)
            items = (data.get("data") or {}).get("fastNewsList") or []
            if not items:
                break
            last_ts = None
            for it in items:
                code = it.get("code") or ""
                if code in seen:
                    continue
                seen.add(code)
                show = it.get("showTime") or ""
                # 时间过滤：只留最近 days 天（隔夜窗口足够）
                if show:
                    try:
                        if (
                            time.mktime(time.strptime(show[:19], "%Y-%m-%d %H:%M:%S"))
                            < cutoff_ts
                        ):
                            continue
                    except Exception:
                        pass
                title = it.get("title") or ""
                summary = it.get("summary") or ""
                text = (title + " " + summary).strip()
                if not text:
                    continue
                # 关联股票/板块："90.BKxxxx"=板块 "0.xxxxxx"/"1.xxxxxx"=股票
                stocks = []
                sectors = []
                for s in it.get("stockList") or []:
                    s = str(s)
                    if s.startswith("90.BK"):
                        sectors.append(s.replace("90.BK", "BK"))
                    else:
                        parts = s.split(".")
                        if len(parts) == 2:
                            stocks.append(parts[1])
                tone, imp = _anno_tone(title + " " + summary)
                out.append(
                    {
                        "source": "东财7x24",
                        "time": show[11:16] if len(show) >= 16 else "",
                        "date": show[:10] if show else "",
                        "title": title[:120],
                        "text": (text[:260]),
                        "tag": "",
                        "tone": tone,
                        "importance": imp,
                        "stocks": stocks[:5],
                        "sectors": sectors[:3],
                    }
                )
                last_ts = it.get("realSort") or it.get("code") or ""
            if not last_ts:
                break
            sort_end = last_ts
            pages += 1
    except Exception as e:
        out = [{"error": f"东财7x24快讯抓取失败: {e}"}]
    if out and not any("error" in x for x in out):
        LAST_GOOD["em_fast_news"] = out
    else:
        prev = LAST_GOOD.get("em_fast_news")
        if prev:
            return prev
    return out[:limit]


def fetch_sina_roll_news(force: bool = False, limit: int = 40, days: int = 2) -> list:
    """新浪财经滚动新闻（政策/宏观/产业），按时间过滤隔夜窗口"""
    out = []
    try:
        today = _today_str()
        yesterday = time.strftime("%Y-%m-%d", time.localtime(time.time() - 86400))
        for page in (1, 2):
            raw = http_get(
                "https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2516&k=&num=50&page=%d"
                % page,
                force=force,
            )
            data = json.loads(raw)
            items = ((data.get("result") or {}).get("data")) or []
            for it in items:
                t = it.get("intime") or ""
                # intime 是 unix 时间戳（秒）：1787381874
                if t.isdigit() and len(t) >= 10:
                    lt = time.localtime(int(t[:10]))
                    t = time.strftime("%Y-%m-%d %H:%M:%S", lt)
                title = it.get("title") or ""
                intro = it.get("intro") or ""
                text = (title + " " + intro).strip()
                if not text:
                    continue
                if len(t) >= 10:
                    day = t[:10]
                    if day != today and day != yesterday:
                        continue
                tone, imp = _anno_tone(text)
                out.append(
                    {
                        "source": "新浪滚动",
                        "time": t[11:16] if len(t) >= 16 else "",
                        "date": t[:10] if len(t) >= 10 else today,
                        "title": title[:120],
                        "text": text[:260],
                        "tag": "",
                        "tone": tone,
                        "importance": imp,
                        "stocks": [],
                        "sectors": [],
                    }
                )
            if len(out) >= limit:
                break
        out = out[:limit]
    except Exception as e:
        out = [{"error": f"新浪滚动新闻抓取失败: {e}"}]
    if out and not any("error" in x for x in out):
        LAST_GOOD["sina_roll_news"] = out
    else:
        prev = LAST_GOOD.get("sina_roll_news")
        if prev:
            return prev
    return out


def fetch_premarket_intel(force: bool = False, news_only: bool = False) -> dict:
    """利好利空全景分析：多源消息池一次拉全（并发），供 LLM 全网利好/利空研判"""
    t0 = time.time()
    results: dict = {}
    with ThreadPoolExecutor(max_workers=10) as ex:
        f1 = ex.submit(fetch_em_fast_news, force, 80, 2)  # 东财7x24快讯（带股票关联）
        f2 = ex.submit(fetch_overnight_news, force, 80)  # 新浪7x24隔夜快讯
        f3 = ex.submit(fetch_sina_roll_news, force, 40, 2)  # 新浪滚动财经
        f4 = ex.submit(fetch_announcements, 50, force)  # 东财公告
        if not news_only:
            f5 = ex.submit(fetch_us_indexes, force)
            f6 = ex.submit(fetch_us_watch, force)
            f7 = ex.submit(fetch_hk_close, force)
            f8 = ex.submit(fetch_market_temp, force)
            f9 = ex.submit(fetch_sector_flow, force)
            f10 = ex.submit(fetch_gainers, 40, force)
        results["em_fast_news"] = f1.result()
        results["overnight_news"] = f2.result()
        results["sina_roll_news"] = f3.result()
        results["announcements"] = f4.result()
        if not news_only:
            results["us_indexes"] = f5.result()
            results["us_watch"] = f6.result()
            results["hk_close"] = f7.result()
            results["a_prev_close"] = {
                "market": f8.result(),
                "sector_flow": f9.result(),
                "gainers": f10.result(),
            }
    # 统一升级消息标签：先识别重大公司事件，再交给前端/模型；不再让“财报超预期”落成中性低优先级。
    for k in ("em_fast_news", "overnight_news", "sina_roll_news", "announcements"):
        results[k] = [_enrich_news_item(x) for x in (results.get(k) or [])]
    results["major_events"] = _build_major_events(results)
    # 消息池统计
    pool = []
    for k in ("em_fast_news", "overnight_news", "sina_roll_news"):
        for x in results.get(k) or []:
            if isinstance(x, dict) and not x.get("error"):
                pool.append(x)
    results["pool_stats"] = {
        "em_fast": len(results.get("em_fast_news") or []),
        "sina_724": len(results.get("overnight_news") or []),
        "sina_roll": len(results.get("sina_roll_news") or []),
        "announcements": len(results.get("announcements") or []),
        "total_news": len(pool),
        "bull": sum(1 for x in pool if x.get("tone") == "利好"),
        "bear": sum(1 for x in pool if x.get("tone") == "利空"),
        "with_stock": sum(1 for x in pool if x.get("stocks")),
        "with_sector": sum(
            1 for x in pool if x.get("sectors") or x.get("mapped_sectors")
        ),
        "major_events": len(results.get("major_events") or []),
    }
    results["elapsed_ms"] = round((time.time() - t0) * 1000)
    results["fetched_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    return results


if __name__ == "__main__":
    main()


def _tdx_sector_tree_provider():
    """通达信数据源单例（行业树用）；未配置 token 返回 None。"""
    global _TDX_TREE_PROVIDER
    try:
        if _TDX_TREE_PROVIDER is None:
            from tdx_provider import TDXProvider

            _TDX_TREE_PROVIDER = TDXProvider()
        return _TDX_TREE_PROVIDER if _TDX_TREE_PROVIDER.available() else None
    except Exception:
        return None

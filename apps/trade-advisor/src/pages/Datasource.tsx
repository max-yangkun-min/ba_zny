import { useEffect, useState } from "react";
import { Header } from "../components/ui";
import DataHealth from '../v2/DataHealth';

export default function DatasourcePage() {
  const [tdx, setTdx] = useState<any>(null);
  const [token, setToken] = useState("");
  const [tdxBusy, setTdxBusy] = useState(false);
  const [tdxMessage, setTdxMessage] = useState("");
  const tdxAction = async (action: "config" | "test") => {
    setTdxBusy(true); setTdxMessage("");
    try {
      const response = await fetch(`/api/gap-up/tdx/${action}`, {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify(action === "config" ? {token} : {}),
      });
      const status = await response.json();
      if (!response.ok) throw new Error(status.error || "操作失败");
      setTdx(status); setToken(""); setTdxMessage(status.message || "操作完成");
    } catch { setTdxMessage("操作失败，请检查输入及后端连接"); }
    finally { setTdxBusy(false); }
  };
  const [live, setLive] = useState<any>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const refresh = async () => {
    setLoading(true); setError("");
    try {
      const r = await fetch("/api/gap-up/datasource-status", {cache: "no-store"});
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setLive(await r.json());
    } catch (e: any) { setLive(null); setError(`探测失败：${e.message}，请重试`); }
    finally { setLoading(false); }
  };
  useEffect(() => {
    void refresh();
    void fetch("/api/gap-up/tdx/config", {cache: "no-store"})
      .then(r => r.ok ? r.json() : Promise.reject()).then(setTdx)
      .catch(() => setTdxMessage("通达信配置状态读取失败"));
    const visible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, []);
  return <div className="space-y-6">
    <DataHealth/>
    <Header title="数据连接" sub="逐源实际探测；后台每5分钟刷新各类接口，配置存在不代表数据可用。" action={<button className="btn-line" disabled={loading} onClick={refresh}>{loading ? "探测中…" : "重新探测"}</button>} />
    {error && <div role="alert" className="card p-4 text-brand">{error}</div>}
    <div className="card p-5 space-y-3">
      <p>探测时间：{live?.checked_at ? new Date(live.checked_at * 1000).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai"}) : "—"}（请求时间，行情源时间单列）</p>
      <p className="text-xs text-ink-500">A 股行情缺值或关键字段不全时显示数据不足；其他类别按各自来源取数。休市报价仅作为最近交易日数据，不能产生卖出信号。</p>
    </div>
    <div className="card p-5 space-y-3">
      <h2 className="sec-title">通达信</h2>
      {(live?.providers || []).filter((p: any) => p.name === "通达信").map((p: any) => <p key={p.name} className="text-sm">行情连接：{p.probe?.ok ? "正常" : "数据不足或未配置"} · 数据时间：{p.probe?.source_time || "—"}</p>)}
      <p>{tdx?.configured ? "已配置通达信 Token" : "未配置通达信 Token"}</p>
      <label className="block" htmlFor="tdx-token">通达信 Token</label>
      <input id="tdx-token" className="input w-full" type="password" autoComplete="new-password" value={token} onChange={e => setToken(e.target.value)} placeholder="输入新 Token；保存后不回显" />
      <div className="flex gap-3">
        <button className="btn-line" disabled={tdxBusy || !token.trim()} onClick={() => void tdxAction("config")}>保存</button>
        <button className="btn-line" disabled={tdxBusy || !tdx?.configured} onClick={() => void tdxAction("test")}>{tdxBusy ? "处理中…" : "测试连接"}</button>
      </div>
      <p role="status">{tdxMessage}</p>
      <p>最近测试：{tdx?.last_test?.message || "尚未测试"} · {tdx?.last_test?.checked_at ? new Date(tdx.last_test.checked_at * 1000).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai"}) : "—"}</p>
      <p>源时间：{tdx?.last_test?.source_time || "—"}</p>
      <p className="text-xs text-ink-500">A 股报价、日K、分钟行情、交易日历和涨幅榜统一使用通达信，推荐、持仓与复盘使用相同口径。休市展示最近交易数据；资金与当天涨停补充仍受交易时段限制。</p>
    </div>
    <div className="grid lg:grid-cols-2 gap-4">
      {(live?.providers || []).filter((p: any) => p.name !== "通达信").map((p: any) => <div className="card p-5 space-y-2" key={p.name}>
        <h2 className="sec-title">{p.name}</h2>
        <p>配置：{p.configured ? "已配置" : "未配置"}</p>
        <p className="text-xs text-ink-500">保留能力：{(p.capabilities || []).map((c: string) => (({sector_dict: "行业目录", wencai: "智能选股"} as Record<string, string>)[c] || c)).join(" / ") || "—"}；A 股报价已统一使用通达信。相关接口的可用情况见下方健康检测。</p>
        {p.probe?.error && <p className="text-xs text-brand">{p.probe.error}</p>}
      </div>)}
    </div>
    <div className="card p-5 space-y-3">
      <h2 className="sec-title">各类接口健康</h2>
      <p>后台检测时间：{live?.endpoint_health?.checked_at ? new Date(live.endpoint_health.checked_at * 1000).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai"}) : "首次探测中…"}{live?.endpoint_health?.stale ? "（结果过期或尚未完成）" : ""}</p>
      <p className="text-xs text-ink-500">成功代表本次样本字段可用；缺源时间的接口不承诺实时。实时信号另受60秒报价门禁。重新探测按钮读取后台缓存，报价缓存最多60秒。</p>
      <div className="grid lg:grid-cols-2 gap-3">{(live?.endpoint_health?.sources || []).map((s: any) => <div key={s.name} className="border border-paper-200 rounded-lg p-3 min-w-0 break-words">
        <p>{s.name}</p><p className="text-sm">{live.endpoint_health.stale ? "检测结果过期" : s.success_rate === 1 ? "本次可用" : "数据不足/失败"} · {Math.round(s.mean_latency_ms)}ms · 字段完整率{Math.round(s.field_completeness * 100)}%</p>
        <p className="text-xs text-ink-500">源时间：{s.attempts?.[0]?.source_time || "未提供/无法验证"}；HTTP：{s.attempts?.[0]?.http_status || "连接失败"} {s.attempts?.[0]?.reason || ""}</p>
      </div>)}</div>
    </div>
    <div className="card p-5 space-y-2"><h2 className="sec-title">行业范围</h2><p className="text-sm">同花顺行业目录优先，成分分页失败时用东财同名行业或新浪行业并标注近似。宽行业备用仅使用与已验证所选成员的交集，不混概念、不跨范围补数量。</p><a href="https://q.10jqka.com.cn/thshy/" target="_blank" rel="noreferrer" className="inline-flex items-center text-brand">查看同花顺行业入口</a></div>
  </div>;
}

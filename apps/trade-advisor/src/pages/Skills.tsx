import { isAdmin } from "../security";
import ModalShell from "../components/ModalShell";
// ============================================================
// Skill 库（参考稿 10/11/12）
// - 三张卡片：推荐策略（隔日精选）/ 监控策略（冲高风险识别）/ 研究工作流（公开策略研究）
// - 统一分析输出表（规则与版本 / 可核验证据 / 判断结果 / 得分 / 异常处理）
// - 编辑 Skill 弹窗 + 参考来源弹窗
// ============================================================

import { useState, useMemo, useEffect } from "react";
import { Header } from "../components/ui";
import { useAppData, updateSkill, setDefaultSkill, deleteSkill } from "../store";
import { SCORE_RULES } from "../components/PickDetail";
import { DEFAULT_PARAMS } from "../utils/highRisk";
import { loadedSkill, needsShortPromptConfirmation } from "../utils/skillEdit";

export default function SkillsPage() {
  const { skills, loading, error } = useAppData();
  const [editing, setEditing] = useState<any | null>(null);
  const [refOpen, setRefOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const gapSkill = useMemo(
    () => skills.find((s) => s.name === "stock-gap-up") ?? null,
    [skills]
  );

  const editableGapSkill = loadedSkill(gapSkill, loading, error);
  const editingRecord = loadedSkill(skills.find((s) => s.id === editing?.id), loading, error);
  const [saveError, setSaveError] = useState("");

  // Reconcile an already-open editor only when the loaded record changes.
  useEffect(() => {
    if (editingRecord) setEditing({ ...editingRecord });
  }, [editingRecord]);

  const openEditor = (record: typeof gapSkill) => {
    const ready = loadedSkill(record, loading, error);
    if (ready && isAdmin()) { setSaveError(""); setEditing({ ...ready }); }
  };

  // 其他自定义 Skill（非内置三项）
  const customSkills = useMemo(
    () => skills.filter((s) => !["stock-gap-up"].includes(s.name)),
    [skills]
  );

  const saveSkill = async (patch: { name: string; description: string; prompt: string }) => {
    if (!editingRecord || busy) return;
    setSaveError("");
    setBusy(true);
    try {
      await updateSkill(editingRecord.id, patch);
      setEditing(null);
    } catch (e) {
      console.error("[skills] save failed:", e);
      setSaveError("保存失败：" + (e as any)?.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <Header
        title="Skill 库"
        sub="把选择股票的依据变成可编辑、可验证的规则。"
        action={
          <button
            className="btn-dark !text-xs"
            disabled={!isAdmin() || !editableGapSkill || busy}
            onClick={() => openEditor(gapSkill)}
          >
            {loading ? "Skill 加载中…" : "编辑推荐 Skill"}
          </button>
        }
      />

      {!isAdmin() && <p className="text-sm text-ink-500">公共策略由管理员维护，当前账号仅可查看。</p>}
      {loading && <p role="status" className="text-xs text-ink-500">Skill 加载中，加载完成后可查看、编辑和保存。</p>}
      {error && <p role="alert" className="text-xs text-bull">Skill 加载失败：{error}，暂不可编辑。</p>}
      {!loading && !error && !gapSkill && <p role="status" className="text-xs text-ink-500">等待默认 Skill 记录就绪，暂不可编辑。</p>}
      {/* 三张卡片 */}
      <div className="grid md:grid-cols-3 gap-6">
        {/* 推荐策略 */}
        <StrategyCard
          tag="推荐策略"
          title="隔日精选"
          desc={editing?.description || gapSkill?.description?.slice(0, 80) || "行业强度、趋势结构、量价、流动性与风险事件，逐条给出依据和分数。"}
          meta={`${gapSkill?.name ?? "stock-gap-up"} · ${SCORE_RULES.length} 维评分契约`}
          primary={loading ? "加载中…" : "查看与编辑"}
          disabled={!isAdmin() || !editableGapSkill || busy}
          onPrimary={() => openEditor(gapSkill)}
          right={
            gapSkill ? (
              <label className="flex items-center gap-1.5 text-2xs text-ink-500 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!isAdmin()}
                  className="accent-[#C8102E]"
                  checked={!!gapSkill.is_default}
                  onChange={async (e) => {
                    if (e.target.checked && gapSkill.id) await setDefaultSkill(gapSkill.id);
                  }}
                />
                启用
              </label>
            ) : null
          }
        />

        {/* 监控策略 */}
        <StrategyCard
          tag="监控策略"
          title="冲高风险识别"
          desc="组合回撤、VWAP 下破和量价变化，区分预警、确认与失效状态。"
          meta={`默认参数示例：回撤阈值 ${DEFAULT_PARAMS.drawdownPct}% · VWAP ${DEFAULT_PARAMS.vwapBars} 根 · 未回测`}
          primary="调整参数"
          onPrimary={() => { window.location.href = "/holdings"; }}
          right={<span className="text-2xs text-ink-400">仅生成提示</span>}
        />

        {/* 研究工作流 */}
        <StrategyCard
          tag="研究工作流"
          title="公开策略研究"
          desc="从原文提取方法、适用条件与可复现规则，经回测后再纳入策略。"
          meta="研究模板示例 · 尚无已核验参考文献"
          primary="查看参考来源"
          onPrimary={() => setRefOpen(true)}
          right={<span className="text-2xs text-ink-400">作者方法待采集</span>}
        />
      </div>

      {/* 自定义 Skill（若有） */}
      {customSkills.length > 0 && (
        <div className="card">
          <div className="px-6 py-4 border-b border-line">
            <h2 className="sec-title">其他 Skill</h2>
          </div>
          <div className="table-scroll" role="region" aria-label="Skill 参考表格，可横向滚动" tabIndex={0}><table className="tbl">
            <thead>
              <tr>
                <th>名称</th>
                <th>描述</th>
                <th className="text-right w-[140px]">操作</th>
              </tr>
            </thead>
            <tbody>
              {customSkills.map((s) => (
                <tr key={s.id}>
                  <td className="font-medium">
                    {s.name}
                    {s.is_default && <span className="chip chip-bull ml-2">默认</span>}
                  </td>
                  <td className="text-xs text-ink-500">{s.description?.slice(0, 60)}</td>
                  <td className="text-right">
                    <button
                      className="text-xs text-brand hover:underline mr-3"
                      disabled={!isAdmin() || !loadedSkill(s, loading, error) || busy}
                      onClick={() => openEditor(s)}
                    >
                      编辑
                    </button>
                    <button
                      disabled={!isAdmin() || busy}
                      className="text-xs text-ink-400 hover:text-bull"
                      onClick={async () => {
                        if (confirm(`删除 Skill「${s.name}」？`)) await deleteSkill(s.id);
                      }}
                    >
                      删除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}

      {/* 统一分析输出 */}
      <div className="card">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h2 className="sec-title">统一分析输出</h2>
          <span className="text-2xs text-ink-400">每只候选都执行完整规则</span>
        </div>
        <div className="table-scroll" role="region" aria-label="Skill 参考表格，可横向滚动" tabIndex={0}><table className="tbl">
          <thead>
            <tr>
              <th className="w-[22%]">规则与版本</th>
              <th className="w-[24%]">可核验的证据</th>
              <th className="w-[20%]">判断结果</th>
              <th className="w-[16%]">得分</th>
              <th>异常处理</th>
            </tr>
          </thead>
          <tbody>
            {SCORE_RULES.map((r) => (
              <tr key={r.key}>
                <td>
                  <div className="text-sm font-medium text-ink-900">{r.name}</div>
                  <div className="text-2xs text-ink-400 mt-0.5">六维契约 · 20261007 文档</div>
                </td>
                <td className="text-xs text-ink-500">{r.desc}</td>
                <td className="text-xs text-ink-600">有效分 / 数据不足（不计分）</td>
                <td className="text-xs tabular-nums text-ink-600">待实际行情计算</td>
                <td className="text-xs text-ink-500">数据不足显示「数据不足」，不补 0</td>
              </tr>
            ))}
          </tbody>
        </table></div>
        <div className="px-6 py-4 border-t border-line text-2xs text-ink-400">
          规则得分由确定性算法计算，AI 仅负责解读，不改写分值与排序。
        </div>
      </div>

      {editing && (
        <EditModal
          initial={editing}
          busy={busy}
          ready={!!editingRecord}
          saveError={saveError}
          onClose={() => setEditing(null)}
          onSave={saveSkill}
        />
      )}
      {refOpen && <RefModal onClose={() => setRefOpen(false)} />}
    </div>
  );
}

/* ---------------- 策略卡片 ---------------- */
function StrategyCard({
  tag, title, desc, meta, primary, onPrimary, right, disabled = false,
}: {
  tag: string; title: string; desc: string; meta: string;
  primary: string; onPrimary: () => void; right?: React.ReactNode; disabled?: boolean;
}) {
  return (
    <div className="card px-6 py-5 flex flex-col">
      <span className="chip chip-neutral self-start mb-4">{tag}</span>
      <h3 className="text-base font-semibold text-ink-900 mb-2.5">{title}</h3>
      <p className="text-xs text-ink-500 leading-relaxed flex-1">{desc}</p>
      <div className="text-2xs text-ink-400 mt-4 mb-3">{meta}</div>
      <div className="flex items-center justify-between pt-4 border-t border-line">
        <button className="text-xs text-brand hover:underline" disabled={disabled} onClick={onPrimary}>{primary}</button>
        {right}
      </div>
    </div>
  );
}

/* ---------------- 编辑弹窗（参考稿 11） ---------------- */
function EditModal({
  initial, busy, ready, saveError, onClose, onSave,
}: {
  initial: { id?: string; name: string; description: string; prompt: string };
  busy: boolean;
  ready: boolean;
  saveError: string;
  onClose: () => void;
  onSave: (p: { name: string; description: string; prompt: string }) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [desc, setDesc] = useState(initial.description);
  const [prompt, setPrompt] = useState(initial.prompt || "");

  const [confirmShort, setConfirmShort] = useState(false);
  useEffect(() => {
    setName(initial.name);
    setDesc(initial.description);
    setPrompt(initial.prompt);
    setConfirmShort(false);
  }, [initial]);
  useEffect(() => { if (!ready) setConfirmShort(false); }, [ready]);
  const submit = () => {
    if (!ready || busy) return;
    if (needsShortPromptConfirmation(initial.prompt, prompt)) {
      setConfirmShort(true);
      return;
    }
    onSave({ name, description: desc, prompt });
  };

  return (
    <ModalShell onClose={onClose} label="Skill 对话框" className="max-w-2xl">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h3 className="text-base font-semibold text-ink-900">
            编辑{initial.name === "stock-gap-up" ? "隔日精选" : ""} Skill
          </h3>
          <button aria-label="关闭对话框" className="text-ink-400 hover:text-ink-900" onClick={onClose}>✕</button>
        </div>

        <div className="px-6 py-5 overflow-y-auto flex-1">
          <p className="text-xs text-ink-500 mb-5">
            保存后立即生效；修改写入 应用数据库，刷新页面不会丢失。
          </p>

          <div className="mb-4">
            <label className="label" htmlFor="skill-name">名称</label>
            <input id="skill-name" className="input" disabled={!ready || busy} value={name} onChange={(e) => setName(e.target.value)} />
          </div>

          <div className="mb-4">
            <label className="label" htmlFor="skill-description">描述</label>
            <textarea
              id="skill-description" className="input !h-20 resize-none"
              disabled={!ready || busy}
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
            />
          </div>

          <div>
            <label className="label" htmlFor="skill-prompt">分析框架（Skill 提示词）</label>
            <textarea
              id="skill-prompt" className="input !h-64 resize-none font-mono !text-xs leading-relaxed"
              disabled={!ready || busy}
              value={prompt}
              onChange={(e) => { setPrompt(e.target.value); setConfirmShort(false); }}
            />
            <div className="text-2xs text-ink-400 mt-2">
              当前 {prompt.length.toLocaleString()} 字符 · 该提示词会注入 Blade Agent 作为分析框架
            </div>
          </div>
        </div>

        {!ready && <p role="status" className="px-6 text-xs text-ink-500">Skill 加载中或不可用，暂不可保存。</p>}
        {saveError && <p role="alert" className="px-6 text-xs text-bull">{saveError}</p>}
        {confirmShort && ready && (
          <div role="alert" className="mx-6 p-3 border border-line rounded text-xs">
            <p>正文从 {initial.prompt.length} 字符缩短到 {prompt.length} 字符，不到原长度的一半。确认用短正文覆盖原策略吗？</p>
            <div className="flex gap-2 mt-3">
              <button className="btn-line !text-xs" disabled={busy} onClick={() => setConfirmShort(false)}>返回编辑</button>
              <button className="btn-primary !text-xs" disabled={!ready || busy} onClick={() => onSave({ name, description: desc, prompt })}>确认覆盖正文</button>
            </div>
          </div>
        )}
        <div className="px-6 py-4 border-t border-line flex justify-end gap-2">
          <button className="btn-line !text-xs" onClick={onClose}>取消</button>
          <button
            className="btn-primary !text-xs"
            disabled={!ready || busy}
            onClick={submit}
          >
            {!ready ? "加载中…" : busy ? "保存中…" : "保存"}
          </button>
        </div>
    </ModalShell>
  );
}

/* ---------------- 参考来源弹窗（参考稿 12） ---------------- */
function RefModal({ onClose }: { onClose: () => void }) {
  return (
    <ModalShell onClose={onClose} label="Skill 对话框" className="max-w-xl">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h3 className="text-base font-semibold text-ink-900">公开策略研究</h3>
          <button aria-label="关闭对话框" className="text-ink-400 hover:text-ink-900" onClick={onClose}>✕</button>
        </div>
        <div className="px-6 py-5">
          <p className="text-xs text-ink-500 mb-5">文档支持指标实现，不证明能够预测全天最高点。</p>

          <RefItem
            title="VWAP（成交量加权均价）"
            desc="以成交量加权的均价作为价格相对成交重心的参考，用于判断日内多空成本分界。"
          />
          <RefItem
            title="跟踪止损（移动止盈）"
            desc="按从最高价回撤的比例保护利润；本身不承诺最高点判断准确率。"
          />

          <div className="bg-canvas-soft rounded p-3 mt-5 text-2xs text-ink-500 leading-relaxed">
            公开投资者方法待采集：原文溯源 → 规则提取 → 回测 → 人工复核 → 加入 Skill。
          </div>
        </div>
        <div className="px-6 py-4 border-t border-line text-right">
          <button className="btn-line !text-xs" onClick={onClose}>关闭</button>
        </div>
    </ModalShell>
  );
}

function RefItem({ title, desc }: { title: string; desc: string }) {
  return (
    <div className="dataClient-4 mb-4 border-b border-line last:border-b-0 last:dataClient-0 last:mb-0">
      <div className="text-sm font-medium text-ink-900 mb-1.5">{title}</div>
      <div className="text-xs text-ink-500 leading-relaxed">{desc}</div>
    </div>
  );
}

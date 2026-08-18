import type { ProductSpec } from '@/components/elite-design/studio/spec/schema'
import { sortedConcerns } from '@/components/elite-design/studio/spec/schema'

export type Tab = 'module' | 'story' | 'data'
export type AppMode = 'demo' | 'free'

export type Speed = 'fast' | 'normal' | 'slow'
export const SPEED_MS: Record<Speed, number> = { fast: 1600, normal: 2600, slow: 4200 }

export type SubSize = 'small' | 'medium' | 'large'
export const SUBTITLE_FS: Record<SubSize, number> = { small: 17, medium: 21, large: 26 }

export interface DemoConfig {
  storyIds: string[]
  showAssumptions: boolean
  speed: Speed
  subtitleSize: SubSize
}

const TABS: Array<{ id: Tab; label: string; hint: string }> = [
  { id: 'module', label: '模块演示', hint: '聚光灯引导 · 在哪' },
  { id: 'story', label: '故事演示', hint: '模拟操作 · 怎么用' },
  { id: 'data', label: '数据演示', hint: '链路图+算法 · 数据怎么走' },
]

interface Props {
  spec: ProductSpec
  appMode: AppMode
  setAppMode: (m: AppMode) => void
  tab: Tab
  setTab: (t: Tab) => void
  cfg: DemoConfig
  setCfg: (c: DemoConfig) => void
  moduleIds: string[]
  setModuleIds: (ids: string[]) => void
}

export function ControlPanel({ spec, appMode, setAppMode, tab, setTab, cfg, setCfg, moduleIds, setModuleIds }: Props) {
  const toggleModule = (id: string) =>
    setModuleIds(moduleIds.includes(id) ? moduleIds.filter((m) => m !== id) : [...moduleIds, id])
  const toggleStory = (id: string) =>
    setCfg({
      ...cfg,
      storyIds: cfg.storyIds.includes(id) ? cfg.storyIds.filter((x) => x !== id) : [...cfg.storyIds, id],
    })
  const concerns = sortedConcerns(spec)

  return (
    <div className="ctrl">
      <div className="ctrl-head">
        <span className="ctrl-title">控制台</span>
      </div>

      {/* 顶级模式切换 */}
      <div className="ctrl-section">
        <div className="seg seg-full">
          <button type="button" className={appMode === 'demo' ? 'on' : ''} onClick={() => setAppMode('demo')}>演示模式</button>
          <button type="button" className={appMode === 'free' ? 'on' : ''} onClick={() => setAppMode('free')}>自由游览</button>
        </div>
      </div>

      {appMode === 'demo' ? (
        <>
          <div className="ctrl-section">
            <div className="ctrl-label">视角</div>
            <div className="tabs-v">
              {TABS.map((t) => (
                <button type="button" key={t.id} className={`vtab${t.id === tab ? ' vtab-active' : ''}`} onClick={() => setTab(t.id)}>
                  <span className="vtab-label">{t.label}</span>
                  <span className="vtab-hint">{t.hint}</span>
                </button>
              ))}
            </div>
          </div>

          {tab !== 'data' && (
            <div className="ctrl-section">
              <div className="ctrl-label">演示配置</div>
              <div className="ctrl-sublabel">播放速度</div>
              <div className="seg seg-full">
                {(['fast', 'normal', 'slow'] as const).map((s) => (
                  <button type="button" key={s} className={cfg.speed === s ? 'on' : ''} onClick={() => setCfg({ ...cfg, speed: s })}>
                    {s === 'fast' ? '快' : s === 'normal' ? '中' : '慢'}
                  </button>
                ))}
              </div>
              {tab === 'story' && (
                <>
                  <div className="ctrl-sublabel">字幕大小</div>
                  <div className="seg seg-full">
                    {(['small', 'medium', 'large'] as const).map((s) => (
                      <button
                        type="button"
                        key={s}
                        className={cfg.subtitleSize === s ? 'on' : ''}
                        onClick={() => setCfg({ ...cfg, subtitleSize: s })}
                      >
                        {s === 'small' ? '小' : s === 'medium' ? '中' : '大'}
                      </button>
                    ))}
                  </div>
                  {spec.userStories.length > 0 && (
                    <div className="mod-select">
                      <div className="ctrl-sublabel">演示哪些故事</div>
                      {spec.userStories.map((s) => (
                        <label key={s.id} className="toggle">
                          <input type="checkbox" checked={cfg.storyIds.includes(s.id)} onChange={() => toggleStory(s.id)} />
                          <span className="toggle-name">{s.name}</span>
                          <span className="toggle-count">{s.steps.length} 步</span>
                        </label>
                      ))}
                    </div>
                  )}
                </>
              )}
              {tab === 'module' && (
                <>
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={cfg.showAssumptions}
                      onChange={(e) => setCfg({ ...cfg, showAssumptions: e.target.checked })}
                    />
                    显示假设标注
                  </label>
                  {spec.modules.length > 0 && (
                    <div className="mod-select">
                      <div className="ctrl-sublabel">演示哪些模块</div>
                      {spec.modules.map((m) => (
                        <label key={m.id} className="toggle">
                          <input
                            type="checkbox"
                            checked={moduleIds.includes(m.id)}
                            onChange={() => toggleModule(m.id)}
                          />
                          {m.name}
                        </label>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="ctrl-section">
          <div className="ctrl-label">自由游览</div>
          <p className="ctrl-note">没有进度条，直接点原型体验：点按钮会改数据、会跳页。顶部可切换页面、重置数据。</p>
        </div>
      )}

      {concerns.length > 0 && (
        <div className="ctrl-section">
          <div className="ctrl-label">本次演示重点</div>
          <div className="concern-col">
            {concerns.map((c, i) => (
              <div key={c.id} className="concern-pill" title={c.statement}>
                <span className="concern-rank">{i + 1}</span>
                <span className="concern-text">{c.statement}</span>
                <span className={`src src-${c.source}`}>{c.source === 'user' ? '用户' : '假设'}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

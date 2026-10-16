/* Local interaction prototype. No API, credentials, market data or real agent execution. */
'use strict';
const $ = (selector, parent = document) => parent.querySelector(selector);
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const paths = {
  strategy:'M4 17l5-5 4 3 7-10M15 5h5v5M4 5v15h16',
  backtest:'M4 19h16M6 15V9m6 6V4m6 11v-7',
  review:'M5 4h14v16H5zM8 8h8m-8 4h8m-8 4h5',
  push:'M6 8a6 6 0 0 1 12 0v6l2 3H4l2-3zm4 12h4',
  data:'M4 6c0-4 16-4 16 0s-16 4-16 0M4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0',
  settings:'M4 7h16M4 17h16M8 4v6M16 14v6',
  users:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M17 4a4 4 0 0 1 0 7M22 21v-2a4 4 0 0 0-3-4',
  plus:'M12 5v14M5 12h14',
  arrow:'M5 12h14m-5-5 5 5-5 5',
  play:'m8 5 11 7-11 7z',
  edit:'m4 16 11-11 4 4-11 11H4zm9-9 4 4',
  spark:'m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z'
};
function icon(name) { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name] || paths.strategy}"/></svg>`; }
const pages = [ ['strategies','策略工作台','strategy'],['backtest','历史回测','backtest'],['review','推荐复盘','review'],['push','推荐推送','push'],['data','数据能力','data'],['settings','配置中心','settings'],['users','用户管理','users'] ];
function demoIdentity() { try { const role=sessionStorage.getItem('trade-advisor-demo-role');return ['admin','user'].includes(role)?role:null; } catch { return null; } }
const strategies = [
  {id:'trend',name:'趋势回踩精选',source:'private',version:'1.3',color:'',desc:'在上升趋势中寻找缩量回踩机会，结合价格结构判断延续性。',tags:['日线趋势','量价结构'],time:'交易日 14:30',data:['日K','报价','交易日历'],enabled:true,ready:true,principles:'优先关注趋势清晰、回踩时成交量收缩的标的。结合均线结构与价格位置解释机会与风险；证据不足时不形成推荐。',rule:'日线收盘价在20日均线之上；回踩期间成交量低于近20日均量。'},
  {id:'rotation',name:'行业强弱轮动',source:'private',version:'1.1',color:'teal',desc:'跟踪行业相对强弱，识别资金与价格结构一致的轮动机会。',tags:['行业轮动','相对强弱'],time:'交易日 15:10',data:['日K','行业成分','行业资金'],enabled:true,ready:false,principles:'用行业相对强弱提出候选，再结合行业资金确认。任何必要数据缺失时解释原因，不用价格替代资金结论。',rule:'比较行业近20日表现与参考指数，核验行业成分和资金覆盖。'},
  {id:'gap',name:'次日窗口观察',source:'builtin',version:'2.0',color:'sand',desc:'观察尾盘结构与次日开盘窗口，作为内置策略供选择与研究。',tags:['短线观察','开盘窗口'],time:'交易日 14:50',data:['日K','分钟线','报价'],enabled:false,ready:true,principles:'分析尾盘与次日开盘结构。窗口内冲高只作为观察指标，不能等同于实际成交收益。',rule:'计算尾盘价格结构与次日窗口表现，保留原始时间与数据来源。'}
];
const state = {
  role:demoIdentity(),settingsTab:'account',userQuery:'',userFilter:'all',
  config:{displayName:'林舟',userDisplayName:'陈琳',dailyLimit:20,concurrency:2,notify:true,assistant:false,model:'平台默认模型',timeout:180},
  users:[{id:'admin',username:'admin',name:'林舟',role:'admin',quota:50,disabled:false,last:'10.13 14:22'},{id:'trader',username:'trader',name:'陈琳',role:'user',quota:20,disabled:false,last:'10.13 09:18'},{id:'research',username:'research',name:'研究账号',role:'user',quota:10,disabled:true,last:'10.10 16:40'}],
  page:'strategies',filter:'all',query:'',selected:'trend',connected:true,
  scope:{mode:'all',industries:[]},
  scenario:'normal',running:false,run:null,runCount:3,
  editor:null,editorTab:'overview',generated:false,validated:false,
  bt:null,btBusy:false,deliveryRetried:false,
  subscriptions:[{id:'s1',strategy:'trend',version:'1.3',time:'14:30',enabled:true},{id:'s2',strategy:'rotation',version:'1.1',time:'15:10',enabled:true}]
};
const scriptTemplate = `# 计算脚本 · 原型示意，不在浏览器执行\n# 实际实现由策略版本绑定数据契约，在 BA 沙盒运行。\ndef compute(daily_bars):\n    if len(daily_bars) < 20:\n        return {"status": "insufficient", "reason": "日K不足20条"}\n    closes = [bar["close"] for bar in daily_bars[-20:]]\n    volumes = [bar["volume"] for bar in daily_bars[-20:]]\n    mean_close = sum(closes) / len(closes)\n    mean_volume = sum(volumes) / len(volumes)\n    return {\n        "above_ma20": closes[-1] > mean_close,\n        "volume_ratio": volumes[-1] / mean_volume if mean_volume else None,\n        "source": "通达信",\n        "market_time": daily_bars[-1]["market_time"]\n    }\n\n# 计算结果交给智能体结合定性原则判断；不强制推荐数量。`;
function selected() { return strategies.find(s => s.id === state.selected) || strategies[0]; }
function scopeLabel(scope=state.scope) { return !scope||scope.mode==='all'?'全部行业':scope.industries.join('、'); }
function scopeControl() { return `<button class="button scope-control" data-action="select-scope">${icon('data')} 研究范围：${escapeHTML(scopeLabel())}<span>⌄</span></button>`; }
function scopeDialog() {
  const groups=[['电子',['半导体','消费电子','元件']],['电力设备',['光伏设备','电池','电网设备']],['机械设备',['自动化设备','工程机械']],['医药生物',['化学制药','医疗器械']],['汽车',['汽车整车','汽车零部件']],['食品饮料',['白酒','食品加工']]];
  openDialog('选择本次研究范围',`<div class="notice blue">示例行业目录。正式目录、成分与可用范围以已验证的数据源为准。行业选择仅缩小研究范围，不替代策略判断。</div><div class="scope-modes"><label><input type="radio" name="scope-mode" value="all" ${state.scope.mode==='all'?'checked':''}> 全部行业</label><label><input type="radio" name="scope-mode" value="industry" ${state.scope.mode==='industry'?'checked':''}> 指定行业（可多选）</label></div><div class="industry-groups">${groups.map(([group,children])=>`<section><h3>${group}</h3><div class="industry-options">${children.map(name=>`<label><input type="checkbox" name="scope-industry" value="${name}" ${state.scope.industries.includes(name)?'checked':''} ${state.scope.mode==='all'?'disabled':''}><span>${name}</span></label>`).join('')}</div></section>`).join('')}</div><p id="scope-count">${state.scope.mode==='all'?'当前选择：全部行业':`已选择 ${state.scope.industries.length} 个行业`}</p><div id="scope-error" class="form-error" role="alert"></div><p>范围保存到下一次手动运行，并冻结在该次运行的快照中。修改范围不会改写已开始的任务、旧推荐或定时订阅。最终研究对象应是所选行业与策略适用范围的交集。</p>`,`${button('取消','close-dialog')}${button('应用研究范围','save-scope',true)}`);
}
function tag(text, color = '') { return `<span class="tag ${color}">${escapeHTML(text)}</span>`; }
function button(text, action, primary = false, extra = '') { return `<button class="button ${primary ? 'primary' : ''}" data-action="${action}" ${extra}>${text}</button>`; }
function pageHeading(eyebrow, title, description, actions = '') { return `<div class="page-heading"><div><div class="eyebrow">${eyebrow}</div><h1>${title}</h1><p>${description}</p></div><div class="heading-actions">${actions}</div></div>`; }
function metric(title, value, unit, note, symbol='↗') { return `<div class="metric"><div class="metric-top"><span>${title}</span><span class="metric-icon">${symbol}</span></div><div class="metric-value">${value}<span>${unit}</span></div><div class="metric-note">${note}</div></div>`; }
function strategyOptions(includeAll = false) { return `${includeAll ? '<option value="all" selected>全部策略</option>' : ''}${strategies.map(s => `<option value="${s.id}" ${!includeAll && s.id === state.selected ? 'selected' : ''}>${escapeHTML(s.name)} · v${s.version}</option>`).join('')}`; }
function navigate(page) { if(location.hash === `#${page}`) render(); else location.hash = page; }
function displayName() { return state.role==='admin'?state.config.displayName:state.config.userDisplayName; }
function render() {
  const hash = location.hash.slice(1).split('?')[0] || 'strategies';
  document.body.classList.toggle('auth-layout',!state.role || ['login','setup'].includes(hash));
  if(!state.role || ['login','setup'].includes(hash)) {
    state.page=hash==='setup'?'setup':'login';$('#content').innerHTML=state.page==='setup'?setupPage():loginPage();return;
  }
  $('#account-label').textContent=displayName();
  $('.workspace small').textContent=displayName()+' · '+(state.role==='admin'?'管理员':'个人工作区');
  for(const avatar of document.querySelectorAll('.avatar'))avatar.textContent=displayName().slice(0,1);
  state.page = [...pages.map(p => p[0]),'run','editor'].includes(hash) ? hash : 'strategies';
  $('#breadcrumb').textContent = ({run:'策略运行',editor:'策略编辑'})[state.page] || pages.find(p => p[0] === state.page)?.[1];
  $('#navigation').innerHTML = pages.filter(p=>p[0]!=='users'||state.role==='admin').map(([id, label, glyph]) => `<button class="nav-button ${(state.page === id || (id === 'strategies' && ['run','editor'].includes(state.page))) ? 'active' : ''}" data-page="${id}" ${state.page === id ? 'aria-current="page"' : ''}>${icon(glyph)}<span>${label}</span>${id === 'strategies' ? `<span class="nav-count">${strategies.length}</span>` : ''}</button>`).join('');
  $('#connection-dot').classList.toggle('warn',!state.connected);
  $('#connection-text').textContent = state.connected ? '数据能力 · 示例状态' : '数据断连 · 示例状态';
  const renderers = {strategies:dashboard,run:runPage,editor:editorPage,backtest:backtestPage,review:reviewPage,push:pushPage,data:dataPage,settings:settingsPage,users:usersPage};
  $('#content').innerHTML = renderers[state.page]();
  updateRunBanner();
  if(state.page === 'backtest' && state.bt) {
    for(const [name,value] of Object.entries(state.bt)) {
      const field = $('#backtest-form').elements.namedItem(name);
      if(field) field.value = value;
    }
  }
  $('#content').focus({preventScroll:true});
}
function strategyCard(s) {
  return `<article class="strategy-card"><div class="card-top"><div class="strategy-icon ${s.color}">${icon(s.id === 'rotation' ? 'data' : 'strategy')}</div>${tag(s.source === 'builtin' ? '内置策略' : '仅我可见',s.source === 'builtin' ? '' : 'blue')}</div><h3>${escapeHTML(s.name)} <small>v${s.version}</small></h3><p>${escapeHTML(s.desc)}</p><div class="card-meta">${s.tags.map(t => tag(t)).join('')}${!s.ready ? tag('资金能力待核实','amber') : ''}</div><div class="card-footer"><span>◷ ${escapeHTML(s.time.replace('交易日 ',''))} · ${s.enabled ? '已订阅' : '未订阅'}</span><div class="actions"><button class="text-button" data-action="edit" data-id="${s.id}">${s.source === 'builtin' ? '创建副本' : '编辑'}</button><button class="button primary card-use" data-action="open-run" data-id="${s.id}">使用策略 ${icon('arrow')}</button></div></div></article>`;
}
function dashboard() {
  const filtered = strategies.filter(s => (state.filter === 'all' || s.source === state.filter) && (!state.query || `${s.name} ${s.desc}`.includes(state.query)));
  return pageHeading('STRATEGY WORKSPACE','策略工作台','选择策略，运行分析，查看本次结论与依据。',button(`${icon('plus')} 创建策略`,'create')) +
    `<section class="quick-use"><div class="quick-intro"><div class="eyebrow">RUN YOUR STRATEGY</div><h2>开始一次策略分析</h2><p>使用已保存的版本，寻找有依据的观察机会。</p></div><div class="quick-controls"><label class="field" for="quick-strategy">选择策略<select id="quick-strategy">${strategyOptions()}</select></label><div class="quick-submit">${button(`${icon('play')} 立即运行`,'quick-run',true,state.running?'disabled':'')}<small>示例分析 · 不进行交易</small></div></div><div class="quick-meta">${scopeControl()}<span>固定版本 <strong id="quick-version">v${selected().version}</strong></span><span id="quick-note">${selected().ready?'取数 → 计算与分析 → 保存结论':'必要数据待核实；缺失时保留失败原因'}</span></div></section>` +
    `${!state.connected ? '<div class="notice">行情连接不可用。已有策略、历史结果仍可查看；新运行将记录数据不足。</div>' : ''}<div class="section-heading"><h2>策略库 <small>${strategies.length} STRATEGIES</small></h2><div class="actions"><div class="tabs" aria-label="策略筛选">${[['all','全部'],['private','我的策略'],['builtin','内置策略']].map(([id,label])=>`<button class="tab ${state.filter===id?'active':''}" data-action="filter" data-filter="${id}" aria-pressed="${state.filter===id}">${label}</button>`).join('')}</div><label class="search"><span aria-hidden="true">⌕</span><input id="strategy-search" aria-label="搜索策略" placeholder="搜索策略…" value="${escapeHTML(state.query)}"></label></div></div><div class="strategy-grid">${filtered.length ? filtered.map(strategyCard).join('') : '<div class="panel empty"><h3>没有匹配的策略</h3><p>试试其他关键词，或创建一个自己的策略。</p></div>'}</div>` +
    `<div class="metrics">${metric('可用策略',strategies.length,'个',`${strategies.filter(s=>s.source==='private').length} 个私有 · 1 个内置`,'◇')}${metric('今日运行',state.runCount,'次','示例记录 · 含数据不足结果','◷')}${metric('推荐复盘','8','批','6 批可评估 · 2 批数据待补','▤')}${metric('启用订阅',state.subscriptions.filter(s=>s.enabled).length,'个','交易日执行 · 版本已固定','♧')}</div>` +
    `<div class="lower-grid"><section class="panel"><div class="panel-head"><h2>最近运行</h2><small>每次运行保留原始版本</small></div>${state.run ? `<div class="run-row"><span class="run-symbol">${state.run.failed?'!':'✓'}</span><div><strong>${escapeHTML(state.run.name)} <span style="color:#9aa5b8">v${state.run.version}</span></strong><small>手动运行 · 原型会话内记录</small></div>${tag(state.run.failed?'数据不足':state.run.empty?'无推荐':'分析完成',state.run.failed?'amber':'green')}<button class="text-button" data-action="last-run">查看</button></div>` : ''}<div class="run-row"><span class="run-symbol">✓</span><div><strong>趋势回踩精选 <span style="color:#9aa5b8">v1.3</span></strong><small>10.13 14:30 · 定时推荐 · 示例记录</small></div>${tag('2 个观察标的','green')}<button class="text-button" data-action="sample-run">查看</button></div><div class="run-row"><span class="run-symbol" style="color:#ae8546">!</span><div><strong>行业强弱轮动 <span style="color:#9aa5b8">v1.1</span></strong><small>10.13 15:10 · 示例缺少行业资金历史</small></div>${tag('数据不足','amber')}<button class="text-button" data-action="failed-run">查看</button></div><div class="run-row"><span class="run-symbol">✓</span><div><strong>趋势回踩精选 <span style="color:#9aa5b8">v1.2</span></strong><small>10.12 14:30 · 定时推荐 · 示例记录</small></div>${tag('无推荐','')}<button class="text-button" data-action="empty-run">查看</button></div></section><section class="panel"><div class="panel-head"><h2>推荐时间</h2><button class="text-button" data-page="push">管理 ↗</button></div><div class="timeline">${state.subscriptions.map(sub => `<div class="timeline-row"><span class="timeline-time">${escapeHTML(sub.time)}</span><span class="timeline-pin"></span><div><strong>${escapeHTML(strategies.find(s=>s.id===sub.strategy).name)}</strong><small>交易日 · 北京时间 · v${sub.version}</small>${tag(sub.enabled?'已启用':'已暂停',sub.enabled?'blue':'')}</div></div>`).join('')}</div></section></div>`;
}
function runPage() {
  const s = selected(), r = state.run && state.run.strategy === s.id ? state.run : null;
  return pageHeading('STRATEGY / USE','使用策略','策略版本、数据时点与原始结论保存在同一次运行中。',`<button class="button" data-page="strategies">返回策略库</button>${button(`${icon('edit')} ${s.source==='builtin'?'创建私有副本':'编辑策略'}`,'edit',false,`data-id="${s.id}"`)}`) +
    `<div class="toolbar"><div class="run-scope-fields"><label class="field">当前策略<select id="run-strategy">${strategyOptions()}</select></label>${scopeControl()}</div><div class="actions"><label class="field">原型场景<select id="run-scenario"><option value="normal" ${state.scenario==='normal'?'selected':''}>正常推荐</option><option value="empty" ${state.scenario==='empty'?'selected':''}>无符合条件的标的</option><option value="missing" ${state.scenario==='missing'?'selected':''}>必要数据缺失</option></select></label>${button(`${icon('play')} ${state.running?'正在分析…':'运行此版本'}`,'run',true,state.running?'disabled':'')}</div></div>` +
    `<div class="two-column"><section class="panel"><div class="result-hero"><div class="actions">${tag(s.source==='builtin'?'内置策略':'私有策略','blue')}${tag(`v${s.version}`)}${tag('示例策略包')}</div><h2>${escapeHTML(s.name)}</h2><p>${escapeHTML(s.desc)}</p><div class="evidence"><span>推荐时段 ${escapeHTML(s.time)}</span><span>数据 ${s.data.join(' / ')}</span></div></div><div class="panel-body">${state.running && state.running.strategy===s.id ? progressPanel(state.running) : r ? runResult(r) : `<div class="empty"><span class="mini-star">✦</span><h3>让这套策略检查当前机会</h3><p>先获取策略所需数据，再计算特征，由助手结合分析原则形成结论。证据不足时，可以没有推荐。</p>${button('运行一次示例分析','run',true)}</div>`}</div></section><aside class="panel"><div class="panel-head"><h2>策略说明</h2></div><div class="panel-body"><ul class="rules"><li>计算条件<small>${escapeHTML(s.rule)}</small></li><li>分析原则<small>${escapeHTML(s.principles)}</small></li><li>适用条件<small>沪深 A 股；所需数据完整且处于声明的有效时点。</small></li><li>版本与历史<small>运行引用固定版本。保存新版本后，旧推荐与已有订阅继续引用原版本。</small></li></ul><hr class="divider"><button class="text-button" data-page="backtest">用历史数据评估策略 ↗</button></div></aside></div>`;
}
function runResult(r) {
  const history = r.trace ? `<details class="run-history"><summary>查看本次运行过程 · ${r.canceled?'已停止':r.failed?'未形成推荐':'已完成'}</summary><div>${r.trace.map(item=>`<p><span>${item.time}s</span>${escapeHTML(item.text)}</p>`).join('')}</div></details>` : '';
  if(r.canceled)return `<div class="notice"><div><strong>本次分析已停止</strong><p>保留已完成步骤的示例记录，未生成新的推荐。可以调整策略后重新运行。</p></div></div>${history}`;
  if(history) return history + runResult({...r,trace:null});
  const metadata = `<div class="evidence"><span>策略 v${escapeHTML(r.version)} · 原始快照</span><span class="run-scope-snapshot">研究范围：${escapeHTML(r.scope?scopeLabel(r.scope):'未记录（示例历史）')}</span><span>来源：通达信（示例）</span><span>市场时点 10.13 14:30:00</span><span>获取时点 10.13 14:30:02</span></div>`;
  if(r.failed) return `<div class="notice"><div><strong>本次无法形成推荐</strong><p>必要数据${!state.connected?'连接不可用':'缺失：行业资金的完整覆盖无法核实'}。本次不使用替代数据补写结论。</p></div></div>${metadata}<div class="spacer"></div>${button('查看缺失能力','data-details')}`;
  if(r.empty) return `<div class="notice green"><div><strong>本次没有符合条件的标的</strong><p>数据充分，但未发现同时符合价格与量能条件的机会。建议继续观察，保留本次结论。</p></div></div>${metadata}`;
  return `<div class="section-heading"><h2>本次结论</h2>${tag('分析完成','green')}</div><p style="font-size:12px;color:#758197">示例判断：两只候选的趋势仍在延续，回踩量能收缩；关注支撑是否稳定，不追逐单日冲高。</p>${metadata}<div class="spacer"></div><div class="table-scroll"><table><thead><tr><th>观察标的</th><th>建议动作</th><th>依据</th><th></th></tr></thead><tbody><tr><td><strong>示例科技 A</strong><small>样本 A · 非真实行情</small></td><td>${tag('观察','blue')}</td><td>均线趋势向上 · 缩量回踩</td><td><button class="text-button" data-action="evidence" data-sample="a">依据 ↗</button></td></tr><tr><td><strong>示例制造 B</strong><small>样本 B · 非真实行情</small></td><td>${tag('观察','blue')}</td><td>价格守住支撑 · 量能收缩</td><td><button class="text-button" data-action="evidence" data-sample="b">依据 ↗</button></td></tr></tbody></table></div><hr class="divider"><div class="actions">${button('查看原始结论与快照','snapshot')}${button('设置此版本的推荐时间','subscribe')}<button class="text-button" data-page="review">查看推荐复盘 ↗</button></div>`;
}
function newEditor(s) {
  const isCopy = s?.source === 'builtin';
  state.editor = {id:!isCopy && s ? s.id : null,name:s ? s.name + (isCopy?' · 我的副本':'') : '',description:s?.desc || '',principles:s?.principles || '',time:s?.time.replace('交易日 ','') || '14:30',script:s?.script || scriptTemplate,base:s?.version || null,origin:isCopy?'内置策略副本':s?'已有私有策略':'新建私有策略',requiresNews:false,intent:'',messages:[]};
  state.generated = !!s; state.validated = false; state.editorTab = 'overview';
  navigate('editor');
}
function editorPage() {
  if(!state.editor) newEditor(null);
  const e = state.editor;
  return pageHeading('STRATEGY / EDIT','把你的想法，写成策略','自然语言创建与修改；保存前检查数据需求与版本变化。',`${button('退出编辑','exit-editor')}${e.saved?button('使用已保存版本','open-run',false,`data-id="${e.id}"`):''}${button('验证策略','validate',false,!state.generated?'disabled':'')}${button('保存可使用版本','save',true,!state.validated?'disabled':'')}`) +
    `<div class="notice blue"><div><strong>${escapeHTML(e.origin)} · 默认仅我可见</strong>　${e.base ? `基于 v${e.base}。保存会形成独立版本，已有运行、推荐与订阅保留原版本。` : '生成结果先成为草稿，验证通过后再保存为可使用版本。'} 本页助手与验证均为交互演示。</div></div><div class="editor-layout"><section class="panel chat"><div class="panel-head"><h2 class="chat-head"><span>✦</span> 策略创作助手</h2>${tag('仅当前策略','blue')}</div><div class="chat-body"><div class="chat-message assistant"><small>策略助手 · 演示</small>告诉我你想寻找什么样的机会、适合哪些行情，以及什么时候推荐。<br>当前示例允许使用日K、报价与交易日历；新闻、财务和历史分钟深度仍需核实。</div>${e.messages.map(m=>`<div class="chat-message ${m.role}">${escapeHTML(m.text)}</div>`).join('')}${!e.messages.length ? '<button class="button" data-action="prompt-example">试试：趋势上行时寻找缩量回踩</button>' : ''}</div><div class="chat-input"><label for="strategy-intent" class="form-help">描述或修改你的策略</label><textarea id="strategy-intent" placeholder="例如：只用日K，在趋势上行时寻找缩量回踩，交易日14:30推荐。">${escapeHTML(e.intent)}</textarea><div class="actions"><span class="form-help">示例生成 · 不连接真实助手</span>${button(`${icon('spark')} 生成草稿`,'generate',true)}</div></div></section><section class="panel"><div class="panel-head"><h2>${state.generated ? escapeHTML(e.name || '未命名策略') : '策略内容预览'}</h2>${tag(e.saved?'已保存 v'+e.base:state.validated?'验证通过':state.generated?'未验证草稿':'等待生成',e.saved||state.validated?'green':'')}</div><div class="editor-tabs" aria-label="策略内容">${[['overview','策略说明'],['principles','分析原则'],['script','计算脚本'],['validation','验证反馈'],['versions','版本记录']].map(([id,name])=>`<button class="editor-tab ${state.editorTab===id?'active':''}" data-action="editor-tab" data-tab="${id}" aria-pressed="${state.editorTab===id}">${name}</button>`).join('')}</div><div class="editor-content">${editorContent(e)}</div></section></div>`;
}
function editorContent(e) {
  if(!state.generated) return '<div class="empty"><span class="mini-star">✦</span><h3>先描述你的策略想法</h3><p>这里会呈现策略说明、分析原则、计算脚本与验证反馈，形成完整的内容包。</p></div>';
  if(state.editorTab === 'overview') return `<div class="form-row"><label class="field">策略名称<input id="edit-name" value="${escapeHTML(e.name)}" maxlength="40"></label><label class="field">推荐时点（交易日，北京时间）<input id="edit-time" type="time" value="${escapeHTML(e.time)}"></label></div><label class="field">策略说明<textarea id="edit-description">${escapeHTML(e.description)}</textarea></label><h3>数据需求</h3><div class="actions">${tag('日K','blue')}${tag('报价','blue')}${tag('交易日历','blue')}${e.requiresNews?tag('历史新闻 · 尚不可用','amber'):''}</div><p style="margin-top:12px">数据需求由策略内容声明。助手只应使用已经接入并核实的能力。</p><h3>适用条件</h3><p>沪深 A 股；至少 20 条日K；原型未确认真实历史深度。数据不足时停止形成结论。</p><h3>保存后得到什么</h3><p>独立策略版本，包含策略说明、分析原则、计算脚本、数据需求与推荐时段。策略所有权在正式服务中由登录身份决定。</p>`;
  if(state.editorTab === 'principles') return `<h3>策略的定性分析原则</h3><label class="field">交给助手判断的业务原则<textarea id="edit-principles" style="min-height:240px">${escapeHTML(e.principles)}</textarea></label><div class="spacer"></div><div class="notice blue">脚本提供计算特征；助手结合这些原则判断与解释结果。平台不替策略强制固定数量或固定评分方法。</div>`;
  if(state.editorTab === 'script') return `<h3>计算脚本 · compute.py</h3><p style="margin-bottom:16px">以下为内容包的脚本示意。实际代码验证与执行需要真实沙盒，本原型不会执行输入代码。</p><textarea id="edit-script" class="code-editor" spellcheck="false" aria-label="计算脚本">${escapeHTML(e.script)}</textarea>`;
  if(state.editorTab === 'validation') return `<h3>保存前的检查</h3>${!state.validated ? '<div class="notice">当前草稿尚未通过验证，或修改后需要重新验证。</div>' : '<div class="notice green">示例表单检查通过，可演示版本保存。未执行脚本、未验证真实数据权限。</div>'}<ul class="rules"><li>策略内容完整性 ${tag(e.name.trim() && e.description.trim() && e.principles.trim() && e.script.trim()?'已填写':'需补充',e.name.trim()&&e.description.trim()&&e.principles.trim()&&e.script.trim()?'green':'amber')}<small>名称、说明、原则与脚本均有独立字段。</small></li><li>数据能力 ${tag(e.requiresNews?'存在未接入需求':'示例需求可匹配',e.requiresNews?'amber':'green')}<small>${e.requiresNews?'历史新闻尚未核实，不能以今日资讯代替历史信息。':'需求限定为日K、报价与交易日历，实际权限和范围仍需后端验证。'}</small></li><li>脚本执行验证 ${tag('需正式接线','amber')}<small>需在 BA 沙盒校验脚本、数据输出、超时与隔离。</small></li><li>历史与版本引用 ${tag('设计已体现','blue')}<small>保存新版本不会更改推荐快照、进行中的任务或已有订阅版本。</small></li></ul><div class="spacer"></div>${e.requiresNews?button('移除未接入的新闻需求','remove-news'):button('重新检查草稿','validate')}`;
  const s = strategies.find(s=>s.id===e.id);
  return `<h3>版本记录</h3>${s ? `<div class="version-row"><span class="run-symbol">✓</span><div><strong>v${s.version} · 当前可使用版本</strong><p>策略内容与推荐时段随版本保存。历史结果保留各自引用。</p></div>${tag('已保存','green')}</div>` : '<p>尚未保存。首个可使用版本将从 v1.0 开始。</p>'}<div class="version-row"><span class="run-symbol">✎</span><div><strong>当前编辑草稿</strong><p>保存后生成新版本。不会自动升级已有推荐订阅。</p></div>${tag('草稿')}</div>`;
}
function chart() {
  return `<svg class="chart" viewBox="0 0 720 250" role="img" aria-label="示例净值曲线：红色代表策略，灰色代表参考基准。为设计占位数据，不来自真实回测。"><defs><linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#dc636a" stop-opacity=".12"/><stop offset="1" stop-color="#dc636a" stop-opacity="0"/></linearGradient></defs>${[35,80,125,170,215].map((y,i)=>`<line x1="48" y1="${y}" x2="695" y2="${y}" class="chart-grid"/><text x="5" y="${y+4}" class="chart-labels">${(1.20-i*.05).toFixed(2)}</text>`).join('')}<path d="M48 215 73 204 98 209 124 183 150 191 178 158 204 169 230 165 258 134 284 145 310 119 337 130 364 98 391 115 417 84 444 90 470 70 497 78 524 61 550 73 578 43 604 51 631 32 658 43 695 49L695 215H48Z" fill="url(#chart-fill)"/><path class="chart-line" d="M48 215 73 204 98 209 124 183 150 191 178 158 204 169 230 165 258 134 284 145 310 119 337 130 364 98 391 115 417 84 444 90 470 70 497 78 524 61 550 73 578 43 604 51 631 32 658 43 695 49"/><path class="chart-benchmark" d="M48 215 73 214 98 203 124 207 150 195 178 205 204 200 230 190 258 198 284 179 310 188 337 181 364 165 391 172 417 166 444 169 470 155 497 157 524 146 550 149 578 155 604 150 631 143 658 148 695 149"/>${[['起始',48],['区间 25%',209],['区间 50%',370],['区间 75%',531],['结束',670]].map(([label,x])=>`<text x="${x}" y="242" class="chart-labels">${label}</text>`).join('')}</svg>`;
}
function backtestPage() {
  const r = state.bt;
  return pageHeading('HISTORICAL EVALUATION','历史回测','在指定历史区间评估策略，保留当时可用的信息与执行假设。',button('回测方法与限制','backtest-method')) +
    '<div class="notice">以下成交规则、成本与基准仅用于原型示意，尚未作为正式产品默认值。正式实施前需确认口径。</div>' +
    `<div class="two-column"><section class="panel"><div class="panel-head"><h2>回测设置</h2>${tag('固定策略版本','blue')}</div><form id="backtest-form" class="panel-body"><div class="form-row"><label class="field">策略版本<select name="strategy" id="backtest-strategy">${strategyOptions()}</select></label><label class="field">参考基准<select name="benchmark"><option>沪深300（示例）</option><option>中证500（示例）</option></select></label></div><div class="form-row"><label class="field">开始日期<input type="date" name="start" value="${escapeHTML(r?.start||'2026-04-01')}" max="2026-10-12" required></label><label class="field">结束日期<input type="date" name="end" value="${escapeHTML(r?.end||'2026-09-30')}" max="2026-10-12" required></label></div><hr class="divider"><h3 style="margin-bottom:18px">执行假设</h3><div class="form-row"><label class="field">参考成交时点<select name="entry"><option>下一交易日开盘</option><option>下一交易日收盘</option></select></label><label class="field">退出规则<select name="exit"><option>持有5个交易日后收盘</option><option>持有10个交易日后收盘</option></select></label></div><div class="form-row"><label class="field">单标的目标仓位（%）<input name="position" type="number" min="1" max="100" value="10" required></label><label class="field">往返总成本（含滑点，%）<input name="cost" type="number" min="0" max="5" step="0.01" value="0.20" required></label></div><div class="form-row"><label class="field">复权口径<select name="adjustment"><option>当时可得的前复权因子（示意）</option><option>不复权（示意）</option></select></label><label class="field">不可成交处理<select name="unfilled"><option>跳过并保留原因</option></select></label></div><div class="notice blue">每个历史决策点只允许使用当时可获得的数据。新闻或财务历史缺失时，不以今天的材料补写过去。</div><div class="actions">${button(`${icon('play')} ${state.btBusy?'演示运行中…':'开始示例回测'}`,'submit-backtest',true,`type="submit" ${state.btBusy?'disabled':''}`)}<span class="form-help">当前预设不代表实际历史覆盖</span></div></form></section><aside class="panel"><div class="panel-head"><h2>数据与方法</h2></div><div class="panel-body"><ul class="rules"><li>通达信行情<small>实际授权范围、历史深度、复权能力均待核实。</small></li><li>新闻与财务历史<small>未确认接入；依赖此类资料的策略不能做完整历史判断。</small></li><li>可成交性<small>停牌、涨跌停、缺价与退出延迟均需记录，不能默认理想价格成交。</small></li><li>结果可追溯<small>记录策略版本、数据范围、假设、模型配置与运行证据。</small></li><li>原型运行范围<small>仅演示设置与报告结构，指标及曲线为固定占位样例，不计算真实收益。</small></li></ul></div></aside></div>${state.btBusy?'<div class="spacer"></div><div class="notice blue" role="status">正在演示历史决策点检查与结果生成…</div>':''}${r ? backtestResult(r) : ''}`;
}
function backtestResult(r) {
  if(r.failed) return `<div class="spacer"></div><section class="panel"><div class="panel-head"><h2>回测未完成</h2>${tag('数据不足','amber')}</div><div class="panel-body"><div class="notice">${escapeHTML(r.name)} v${r.version} 所需历史数据尚未确认可用。已保存设置，不展示占位收益为成功结果。</div><button class="text-button" data-page="data">查看数据能力 ↗</button></div></section>`;
  return `<div class="spacer"></div><section class="panel" id="backtest-result"><div class="panel-head"><div><h2>回测报告 <small>· 示例占位</small></h2><p class="form-help" style="margin-top:7px">${escapeHTML(r.name)} v${r.version} · ${r.start} — ${r.end}</p></div>${button('查看运行证据','backtest-evidence')}</div><div class="mini-metrics"><div><small>区间收益（样例）</small><strong class="gain">+18.42%</strong></div><div><small>最大回撤（样例）</small><strong>−6.80%</strong></div><div><small>收益波动（样例）</small><strong>12.70%</strong></div></div><div class="panel-body"><div class="legend"><span><i></i>策略净值（示例）</span><span><i class="gray"></i>${escapeHTML(r.benchmark)}</span><span>起始净值 1.00</span></div><div class="spacer"></div>${chart()}<hr class="divider"><div class="facts"><div><dt>成交与退出</dt><dd>${escapeHTML(r.entry)} / ${escapeHTML(r.exit)}</dd></div><div><dt>仓位与成本</dt><dd>单标的 ${r.position}% · 往返总成本 ${r.cost}%</dd></div><div><dt>复权与基准</dt><dd>${escapeHTML(r.adjustment)} / ${escapeHTML(r.benchmark)}</dd></div><div><dt>覆盖与限制（样例）</dt><dd>54 次信号 · 48 次可评估 · 4 次不可成交 · 2 次缺价</dd></div></div><div class="spacer"></div><div class="notice blue">参数已保存到此报告快照；指标与曲线是同一份固定设计样例，不随参数计算。正式结果由确定性收益代码计算，并由助手解释。</div></div></section>`;
}
function reviewPage() {
  return pageHeading('RECOMMENDATION REVIEW','推荐复盘','沿当时的推荐快照，核算截至评估时点的假设收益。',button('收益口径','review-method')) +
    `<div class="notice blue">复盘对象是已产生的推荐。策略后续修改不会重写原结论；“曾冲高”与“可实现收益”分别展示。</div><div class="metrics">${metric('样例推荐批次','8','批','固定推荐时点与版本','▤')}${metric('可评估标的','12','个','仅计入具备可核对价格的记录','◇')}${metric('假设组合收益','+2.36','%','示例口径 · 含不可成交的现金部分','↗')}${metric('未成交 / 待数据','2 / 1','个','单列原因，不按理想价格成交','!')}</div><section class="panel"><div class="panel-head"><div><h2>原始推荐与当前评估</h2><p class="form-help" style="margin-top:8px">评估时点 2026.10.13 15:00 · 参考价格与收益均为示例</p></div><label class="field"><span class="form-help">筛选策略</span><select id="review-filter">${strategyOptions(true)}</select></label></div><div class="table-scroll"><table><thead><tr><th>原推荐 / 版本</th><th>观察标的</th><th>假设参考成交</th><th>截至评估</th><th>假设净收益</th><th>状态</th><th></th></tr></thead><tbody id="review-rows">${reviewRows('all')}</tbody></table></div><div class="panel-body"><div class="notice">示例执行假设：下一交易日开盘参考成交、单标的10%仓位、持有5个交易日后收盘退出、往返总成本0.20%；复权与基准口径待确认。</div><p class="form-help">未成交标的保持现金；价格缺失记录单列且不补零。以上为原型假设，正式口径需在实现前确认。</p></div></section>`;
}
const reviewSamples = [
  {strategy:'trend',date:'10.09 14:30',version:'1.2',name:'示例科技 A',entry:'20.00',current:'20.70',gain:'+3.30%',status:'持有中',color:'blue',kind:'normal'},
  {strategy:'trend',date:'10.09 14:30',version:'1.2',name:'示例制造 B',entry:'32.00',current:'31.60',gain:'−1.45%',status:'持有中',color:'blue',kind:'normal'},
  {strategy:'gap',date:'10.08 14:50',version:'2.0',name:'示例材料 C',entry:'—',current:'—',gain:'—',status:'涨停不可成交',color:'amber',kind:'unfilled'},
  {strategy:'trend',date:'09.29 14:30',version:'1.1',name:'示例设备 D',entry:'18.00',current:'18.90',gain:'+4.80%',status:'已按规则退出',color:'green',kind:'normal'},
  {strategy:'rotation',date:'09.28 15:10',version:'1.0',name:'示例行业 E',entry:'—',current:'—',gain:'—',status:'历史价格缺失',color:'amber',kind:'missing'}
];
function reviewRows(filter) { return reviewSamples.filter(r=>filter==='all'||r.strategy===filter).map((r)=>`<tr><td><strong>${r.date}</strong><small>${escapeHTML(strategies.find(s=>s.id===r.strategy)?.name)} · v${r.version}</small></td><td>${r.name}</td><td class="num">${r.entry==='—'?'—':'¥ '+r.entry}</td><td class="num">${r.current==='—'?'—':'¥ '+r.current}</td><td class="num ${r.gain.startsWith('+')?'gain':r.gain.startsWith('−')?'loss':''}">${r.gain}</td><td>${tag(r.status,r.color)}</td><td><button class="text-button" data-action="review-detail" data-index="${reviewSamples.indexOf(r)}">快照 ↗</button></td></tr>`).join(''); }
function pushPage() {
  return pageHeading('SCHEDULE & DELIVERY','推荐推送','选择策略版本与推荐时间，分别查看分析执行和结果投递。',button(`${icon('plus')} 新建订阅`,'subscribe',true)) +
    `<div class="notice blue"><div><strong>后台运行的产品设计</strong>　正式服务在浏览器关闭后仍按交易日执行。本原型只演示订阅与日志，不创建真实调度或发送消息。</div></div><div class="lower-grid"><section class="panel"><div class="panel-head"><h2>我的订阅</h2>${tag('仅我接收','blue')}</div>${state.subscriptions.map(sub=>{const s=strategies.find(s=>s.id===sub.strategy);return `<div class="subscription"><div class="strategy-icon ${s.color}">${icon('strategy')}</div><div class="subscription-text"><h3>${escapeHTML(s.name)} ${tag(`固定 v${sub.version}`)}</h3><p>交易日 ${escapeHTML(sub.time)} · 北京时间 · 站内通知（拟定渠道）</p><p>${sub.enabled?'启用中；重试沿用同一次推荐，不重复保存':'已暂停；不再发起新推荐'}${sub.version!==s.version?' · 有新版本可用，订阅未自动升级':''}</p></div><button class="switch ${sub.enabled?'on':''}" role="switch" aria-checked="${sub.enabled}" aria-label="${escapeHTML(s.name)}订阅" data-action="toggle-sub" data-id="${sub.id}"></button><button class="text-button" data-action="edit-sub" data-id="${sub.id}">设置</button></div>`}).join('')}</section><aside class="panel"><div class="panel-head"><h2>执行规则 · 待确认</h2></div><div class="panel-body"><ul class="rules"><li>交易日与时区<small>原型按北京时间的单一时点呈现。推荐时段与频率的最终语义待确认。</small></li><li>错过时段<small>示例采用记录“错过”，不自动补发；正式规则待确认。</small></li><li>接收对象与渠道<small>只展示本人站内通知，不配置真实邮箱、企业群或其他渠道。</small></li></ul></div></aside></div><div class="spacer"></div><section class="panel"><div class="panel-head"><h2>执行与投递记录</h2><small>以下为独立示例日志</small></div><div class="table-scroll"><table><thead><tr><th>时间 / 策略版本</th><th>执行状态</th><th>投递状态</th><th>说明</th><th></th></tr></thead><tbody><tr><td><strong>10.13 14:30</strong><small>趋势回踩精选 · v1.3</small></td><td>${tag('成功','green')}</td><td>${tag(state.deliveryRetried?'投递成功':'投递失败',state.deliveryRetried?'green':'red')}</td><td>${state.deliveryRetried?'沿用原推荐快照，仅重试投递':'示例通知服务超时；推荐已保存'}</td><td>${button(state.deliveryRetried?'已重试':'重试投递','retry-delivery',false,state.deliveryRetried?'disabled':'')}</td></tr><tr><td><strong>10.13 15:10</strong><small>行业强弱轮动 · v1.1</small></td><td>${tag('数据不足','amber')}</td><td>${tag('未投递')}</td><td>必要能力缺失；保留失败原因</td><td><button class="text-button" data-action="failed-run">详情</button></td></tr><tr><td><strong>10.11 14:30</strong><small>趋势回踩精选 · v1.3</small></td><td>${tag('非交易日跳过')}</td><td>${tag('未投递')}</td><td>交易日历判定休市，不新建推荐</td><td>—</td></tr><tr><td><strong>10.12 15:10</strong><small>行业强弱轮动 · v1.1</small></td><td>${tag('授权失效','red')}</td><td>${tag('未投递')}</td><td>不以失效身份继续访问数据</td><td><button class="text-button" data-page="data">查看能力</button></td></tr></tbody></table></div></section>`;
}
function dataPage() {
  return pageHeading('DATA CAPABILITIES','数据能力','先核实能力，再让策略使用；每份结果保留来源、时点与缺失情况。',button(state.connected?'演示行情断连':'恢复示例连接','disconnect')) +
    `<div class="notice ${state.connected?'blue':''}">${state.connected?'此页展示拟定数据契约，不代表当前环境已经连接通达信。实际授权、历史范围与数据质量需真实验证。':'断连示例：新运行会记录取数失败；已有策略、推荐快照和示例历史报告仍可查看。'}</div><div class="two-column"><section class="panel"><div class="panel-head"><h2>通达信</h2>${tag(state.connected?'示例连接状态':'示例断连',state.connected?'blue':'amber')}</div><div class="panel-body"><div class="facts"><div><dt>授权配置</dt><dd>正式服务端管理 · 配置归属待确认</dd></div><div><dt>数据市场</dt><dd>沪深 A 股 · 范围待实测核对</dd></div><div><dt>市场时间（样例）</dt><dd>2026.10.13 14:30:00</dd></div><div><dt>获取时间（样例）</dt><dd>2026.10.13 14:30:02</dd></div></div><hr class="divider">${[['实时报价','字段、市场时点与过期门限需实际探测',true],['日K与交易日历','已有接入代码；历史深度与停牌覆盖待核实',true],['分钟行情','历史范围与授权能力尚未核实',false],['行业成分 / 资金','覆盖完整性与历史可用范围待核实',false],['历史新闻 / 财务','本次规划不宣称已接入',false]].map(([name,note,available])=>`<div class="capability-row"><div>${name}<small>${note}</small></div>${tag(available?(state.connected?'有接入代码 · 待实测':'连接不可用'):'未核实',available&&state.connected?'blue':'amber')}</div>`).join('')}</div></section><aside class="panel"><div class="panel-head"><h2>策略可见的能力</h2></div><div class="panel-body"><ul class="rules"><li>只展示允许访问的能力<small>正式助手从用户身份与实际数据授权获得能力清单。</small></li><li>不暴露授权密钥<small>本页不收集真实 Token。策略、助手与结果仅使用许可范围内的数据。</small></li><li>缺失情况进入结果<small>未配置、过期、历史不足、连接失败均保留明确原因。</small></li><li>数据不可用时<small>查看旧结果不依赖新行情；已有历史充足时，可按范围回测。</small></li></ul></div></aside></div>`;
}
function openDialog(title, content, actions = '') {
  const d = $('#detail-dialog');
  $('#dialog-content').innerHTML = `<div class="dialog-heading"><h2>${title}</h2><button class="icon-button" data-action="close-dialog" aria-label="关闭弹窗">×</button></div><div class="dialog-body">${content}</div><div class="dialog-actions">${actions || button('关闭','close-dialog')}</div>`;
  if(!d.open) d.showModal();
}
function toast(message) {
  $('#toast').textContent=message; $('#toast').classList.add('visible');
  clearTimeout(toast.timer); toast.timer=setTimeout(()=>$('#toast').classList.remove('visible'),3200);
}
const executionStages = [
  {at:0,title:'检查策略与版本',detail:'锁定本次使用的策略版本，检查所需数据与适用条件。',log:'运行请求已接收，已固定策略版本。'},
  {at:1200,title:'获取所需数据',detail:'读取策略声明的行情与历史数据，核对来源、时点与缺失字段。',log:'版本检查完成，开始核对所需数据。'},
  {at:2800,title:'计算策略特征',detail:'运行计算脚本，整理量价结构与趋势特征，供助手分析。',log:'示例数据检查通过，开始计算量价特征。'},
  {at:4500,title:'智能体分析',detail:'助手正在结合计算结果与策略原则判断机会、风险与适用限制。',log:'计算产物已准备，助手开始分析。'},
  {at:10000,title:'整理并保存结果',detail:'整理结构化结论、依据与风险，保存原始版本与推荐快照。',log:'示例分析完成，正在整理结论与证据。'}
];
function progressPanel(task) {
  return `<section id="execution-progress" class="execution-progress" aria-label="策略运行过程"><div class="execution-head"><div><span class="tag blue">正在运行 · 阶段 ${task.stage+1} / ${executionStages.length}</span><h2 id="execution-title">${executionStages[task.stage].title}</h2></div><div class="elapsed"><small>已用时间</small><strong id="execution-elapsed">${Math.floor(task.elapsed/1000)}s</strong></div></div><p class="execution-detail">${executionStages[task.stage].detail}</p><div class="scope-frozen">本次固定范围：${escapeHTML(scopeLabel(task.scope))}</div><div class="activity-track" aria-hidden="true"><span></span></div><div class="execution-steps">${executionStages.map((step,index)=>`<div class="execution-step ${index<task.stage?'done':index===task.stage?'current':'pending'}"><span class="step-dot">${index<task.stage?'✓':index+1}</span><div><strong>${step.title}</strong><small>${index<task.stage?'已完成':index===task.stage?'进行中':'等待前序完成'}</small></div>${index===task.stage?'<span class="live-dot" aria-hidden="true"></span>':''}</div>`).join('')}</div><div class="execution-log"><div class="section-heading"><h3>运行反馈</h3>${tag('示例过程')}</div>${task.trace.map(item=>`<p><span>${item.time}s</span>${escapeHTML(item.text)}</p>`).join('')}</div><div class="execution-footer"><p>模型分析耗时会随数据量变化，当前没有准确的剩余时间估计。<br><small>这是约12秒的分阶段演示；反馈为业务事件，不展示模型内部推理。</small></p>${button('停止本次分析','cancel-run')}</div><div class="form-help" style="margin-top:14px">可以切换页面后回来查看。本原型只在当前页面会话演示运行，关闭或刷新将重置。</div></section>`;
}
function updateRunBanner() {
  const banner=$('#active-run-banner');if(!banner)return;
  banner.hidden=!state.running;
  if(state.running)banner.innerHTML=`<div class="active-run-inner"><span class="live-dot" aria-hidden="true"></span><strong>${escapeHTML(state.running.name)} v${state.running.version}</strong><span>${executionStages[state.running.stage].title}</span><button class="text-button" data-action="return-run">查看运行过程 ↗</button></div>`;
}
function startRun() {
  if(state.running)return;
  const s=selected();
  const snapshot={strategy:s.id,name:s.name,version:s.version,scope:{mode:state.scope.mode,industries:[...state.scope.industries]},failed:!state.connected||!s.ready||state.scenario==='missing',empty:state.scenario==='empty',stage:0,elapsed:0,trace:[{time:0,text:'运行请求已接收，已固定策略版本。'}],started:performance.now()};
  state.running=snapshot;render();
  snapshot.timer=setInterval(()=>{
    if(state.running!==snapshot){clearInterval(snapshot.timer);return;}
    snapshot.elapsed=performance.now()-snapshot.started;
    if(snapshot.failed&&snapshot.elapsed>=2400){finishRun(snapshot,'必要数据检查未通过，停止分析；未生成推荐。');return;}
    if(snapshot.elapsed>=11500){finishRun(snapshot,snapshot.empty?'已保存无推荐结论及依据。':'结构化结论与原始版本快照已保存。');return;}
    const nextStage=executionStages.reduce((current,step,index)=>snapshot.elapsed>=step.at?index:current,0);
    if(nextStage!==snapshot.stage){snapshot.stage=nextStage;snapshot.trace.push({time:Math.floor(snapshot.elapsed/1000),text:executionStages[nextStage].log});const container=$('#execution-progress');if(container)container.outerHTML=progressPanel(snapshot);updateRunBanner();}
    const elapsed=$('#execution-elapsed');if(elapsed)elapsed.textContent=Math.floor(snapshot.elapsed/1000)+'s';
  },400);
}
function finishRun(task,message) {
  clearInterval(task.timer);task.trace.push({time:Math.floor(task.elapsed/1000),text:message});
  state.run=task;state.running=false;state.runCount++;render();
  toast(task.canceled?'本次示例分析已停止':task.failed?'本次无法形成推荐，缺失原因已记录':'示例运行已保存固定版本快照');
}
function collectEditor() {
  if(!state.editor) return;
  for(const [id,key] of [['edit-name','name'],['edit-description','description'],['edit-principles','principles'],['edit-script','script'],['edit-time','time'],['strategy-intent','intent']]) if($('#'+id)) state.editor[key]=$('#'+id).value;
}
function showSubscription(sub = null) {
  const s = selected();
  openDialog(sub?'编辑推荐订阅':'新建推荐订阅',`<form id="subscription-form"><div class="form-row"><label class="field">策略<select id="subscription-strategy" ${sub?'disabled':''}>${strategies.map(s=>`<option value="${s.id}" ${s.id===(sub?.strategy||state.selected)?'selected':''}>${escapeHTML(s.name)} · 最新 v${s.version}</option>`).join('')}</select></label><label class="field">交易日推荐时间<input id="subscription-time" type="time" value="${escapeHTML(sub?.time||s.time.replace('交易日 ',''))}" required></label></div><div class="notice blue">保存时固定所选版本。之后保存新策略版本不会自动改变此订阅。</div>${sub?`<label class="field" style="display:block"><input id="upgrade-version" type="checkbox"> 明确升级到该策略最新版本（当前订阅 v${sub.version}）</label><div class="spacer"></div>`:''}<dl class="facts"><div><dt>接收对象</dt><dd>本人 · 林舟</dd></div><div><dt>拟定渠道</dt><dd>站内通知 · 待确认</dd></div><div class="wide"><dt>时段、时区与补发</dt><dd>北京时间；非交易日跳过；错过时段不自动补发（均为原型假设）。</dd></div></dl><p>此操作只修改本页示例状态，不创建真实后台任务。</p></form>`,`${button('取消','close-dialog')}${button('保存示例订阅','save-sub',true,sub?`data-id="${sub.id}"`:'')}`);
}
document.addEventListener('click',event=>{
  const el=event.target.closest('[data-action],[data-page]'); if(!el) return;
  if(el.dataset.page){navigate(el.dataset.page);return;}
  const action=el.dataset.action;
  if(action==='select-scope'){scopeDialog();return;}
  if(action==='save-scope'){
    const mode=$('input[name="scope-mode"]:checked').value;
    const industries=Array.from(document.querySelectorAll('input[name="scope-industry"]:checked'),input=>input.value);
    if(mode==='industry'&&!industries.length){$('#scope-error').textContent='请至少选择一个行业，或选择全部行业。';return;}
    state.scope={mode,industries:mode==='all'?[]:industries};$('#detail-dialog').close();render();toast('研究范围已设置，仅用于下一次手动运行');return;
  }
  if(handleAccountAction(action,el))return;
  if(action==='return-run'){if(state.running){state.selected=state.running.strategy;navigate('run');}return;}
  if(action==='cancel-run'){openDialog('停止本次分析？','<p>停止后不会继续生成新结论。已完成步骤的记录会保留，可以重新发起分析。</p>',`${button('继续等待','close-dialog')}${button('确认停止','confirm-cancel-run',true)}`);return;}
  if(action==='confirm-cancel-run'){$('#detail-dialog').close();if(state.running){state.running.canceled=true;finishRun(state.running,'用户已停止本次分析，未生成新推荐。');}return;}
  if(action==='quick-run'){state.selected=$('#quick-strategy').value;state.scenario='normal';navigate('run');startRun();return;}
  if(action==='close-dialog'){$('#detail-dialog').close();return;}
  if(action==='create'){newEditor(null);return;}
  if(action==='edit'){newEditor(strategies.find(s=>s.id===el.dataset.id)||selected());return;}
  if(action==='exit-editor'){openDialog('保留还是退出编辑？','<p>未保存的草稿仅在当前页面会话内保留。返回工作台后仍可回到编辑页继续；刷新页面会重置示例。</p>',`${button('继续编辑','close-dialog')}${button('返回工作台','leave-editor',true)}`);return;}
  if(action==='leave-editor'){$('#detail-dialog').close();navigate('strategies');return;}
  if(action==='open-run'){state.selected=el.dataset.id;navigate('run');return;}
  if(action==='filter'){state.filter=el.dataset.filter;render();return;}
  if(action==='editor-tab'){collectEditor();state.editorTab=el.dataset.tab;render();return;}
  if(action==='prompt-example'){$('#strategy-intent').value='只用日K，在趋势上行时寻找缩量回踩。不要追高，交易日14:30给出观察建议，数据不足时不推荐。';return;}
  if(action==='generate'){
    collectEditor();const e=state.editor;if(!e.intent.trim()){toast('请先描述你的策略想法');$('#strategy-intent').focus();return;}
    e.requiresNews=/新闻|资讯|财务|财报/.test(e.intent);
    e.messages.push({role:'user',text:e.intent},{role:'assistant',text:e.requiresNews?'已生成示例草稿，但你的需求涉及尚未核实的新闻或财务数据。验证会提示缺失，移除该依赖或实际接入后才能使用。':'已将你的意图保留到草稿中。此原型用趋势回踩模板展示完整策略包；请核对字段、脚本与分析原则，再验证和保存。'});
    e.name=e.name||'我的趋势回踩策略';e.description=`策略意图：${e.intent}`;
    e.principles=e.intent+'\n结合价格结构解释结论，必要数据缺失时不形成推荐。';
    const time=e.intent.match(/(?:[01]?\d|2[0-3]):[0-5]\d/);if(time)e.time=time[0].padStart(5,'0');
    e.intent='';e.saved=false;state.generated=true;state.validated=false;state.editorTab='overview';render();toast('示例草稿已生成，待验证');return;
  }
  if(action==='validate'){
    collectEditor();const e=state.editor;
    state.validated=!!(e.name.trim()&&e.description.trim()&&e.principles.trim()&&e.script.trim()&&/^([01]\d|2[0-3]):[0-5]\d$/.test(e.time)&&!e.requiresNews);
    state.editorTab='validation';render();toast(state.validated?'示例表单检查通过；真实执行待接线':'存在缺失字段或未接入的数据需求');return;
  }
  if(action==='remove-news'){state.editor.requiresNews=false;state.editor.principles='仅依据日K、量价结构与交易日历分析趋势回踩，不依赖新闻或财务资料。数据不足时不形成推荐。';state.editor.description='使用日K筛选上升趋势中的缩量回踩机会，仅输出有量价证据的观察建议。';state.validated=false;render();toast('已修改说明与原则，移除未接入的数据依赖；请重新验证');return;}
  if(action==='save'){
    collectEditor();if(!state.validated){toast('请先验证草稿');return;}
    const e=state.editor;let s=strategies.find(s=>s.id===e.id);
    if(s){const parts=s.version.split('.').map(Number);s.version=`${parts[0]}.${parts[1]+1}`;Object.assign(s,{name:e.name,desc:e.description,principles:e.principles,time:`交易日 ${e.time}`});}
    else{s={id:'private-'+Date.now(),name:e.name,desc:e.description,source:'private',version:'1.0',color:'',tags:['自建策略','量价结构'],time:`交易日 ${e.time}`,data:['日K','报价','交易日历'],enabled:false,ready:true,principles:e.principles,rule:'检查20日均线与缩量特征，具体脚本随版本保存。'};strategies.push(s);}
    s.script=e.script;state.selected=s.id;e.id=s.id;e.base=s.version;e.origin='已保存私有策略';e.saved=true;state.validated=false;state.editorTab='versions';render();toast(`已保存私有 v${s.version}。历史推荐与订阅版本保持原引用。`);return;
  }
  if(action==='run'){
    startRun();return;
  }
  if(['sample-run','failed-run','empty-run'].includes(action)){
    state.selected=action==='failed-run'?'rotation':'trend';const s=selected();state.run={strategy:s.id,name:s.name,version:action==='empty-run'?'1.2':s.version,failed:action==='failed-run',empty:action==='empty-run'};navigate('run');return;
  }
  if(action==='last-run'){state.selected=state.run.strategy;navigate('run');return;}
  if(action==='data-details'){navigate('data');return;}
  if(action==='snapshot'){
    const r=state.run||{...selected(),version:selected().version};
    openDialog('推荐原始快照',`<dl class="facts"><div><dt>策略 / 版本</dt><dd>${escapeHTML(r.name)} · v${r.version}</dd></div><div><dt>推荐时点</dt><dd>2026.10.13 14:30（示例）</dd></div><div><dt>原建议动作</dt><dd>观察 · 不执行真实下单</dd></div><div><dt>数据来源</dt><dd>通达信 · 演示来源标签</dd></div><div class="wide"><dt>原始结论</dt><dd>示例科技 A 与示例制造 B 具备趋势延续与缩量回踩特征，先观察支撑。原结论不随策略修改重写。</dd></div></dl><p>正式系统还需保存原始数据证据、模型配置、计算产物、执行假设与用户归属。</p>`);return;
  }
  if(action==='evidence'){openDialog('结论依据 · 示例样本',`<div class="notice blue">计算产物与助手结论关联展示；以下为设计示例。</div><dl class="facts"><div><dt>20日均线之上</dt><dd>是 · 计算特征</dd></div><div><dt>成交量 / 20日均量</dt><dd>0.72 · 计算特征</dd></div><div><dt>数据市场时点</dt><dd>10.13 14:30:00</dd></div><div><dt>获取时点</dt><dd>10.13 14:30:02</dd></div><div class="wide"><dt>助手解释</dt><dd>缩量回踩与原趋势一致，但支撑未确认，暂列观察候选。不能仅依据两个特征判断未来收益。</dd></div><div class="wide"><dt>风险与缺失</dt><dd>未使用新闻、财务资料；回踩可能演变为趋势失效。</dd></div></dl>`);return;}
  if(action==='subscribe'){showSubscription();return;}
  if(action==='edit-sub'){showSubscription(state.subscriptions.find(s=>s.id===el.dataset.id));return;}
  if(action==='save-sub'){
    if(!$('#subscription-form').reportValidity())return;
    const existing=state.subscriptions.find(s=>s.id===el.dataset.id);const id=$('#subscription-strategy').value;const s=strategies.find(s=>s.id===id);
    const duplicate=state.subscriptions.find(sub=>sub!==existing&&sub.strategy===id&&sub.time===$('#subscription-time').value&&sub.version===s.version);
    if(duplicate){toast('相同策略版本和时点已有示例订阅');return;}
    if(existing){existing.time=$('#subscription-time').value;if($('#upgrade-version').checked)existing.version=s.version;}
    else state.subscriptions.push({id:'sub-'+Date.now(),strategy:id,version:s.version,time:$('#subscription-time').value,enabled:true});
    for(const strategy of strategies)strategy.enabled=state.subscriptions.some(sub=>sub.strategy===strategy.id&&sub.enabled);
    $('#detail-dialog').close();navigate('push');toast('示例订阅已保存；不会创建真实调度');return;
  }
  if(action==='toggle-sub'){const sub=state.subscriptions.find(s=>s.id===el.dataset.id);sub.enabled=!sub.enabled;strategies.find(s=>s.id===sub.strategy).enabled=state.subscriptions.some(s=>s.strategy===sub.strategy&&s.enabled);render();toast(sub.enabled?'示例订阅已启用':'已暂停示例订阅，不再发起新推荐');return;}
  if(action==='retry-delivery'){state.deliveryRetried=true;render();toast('演示投递重试完成；原推荐快照只保留一份');return;}
  if(action==='disconnect'){state.connected=!state.connected;render();toast(state.connected?'恢复示例连接状态':'进入断连场景；已有结果仍可查看');return;}
  if(action==='review-detail'){
    const r=reviewSamples[Number(el.dataset.index)];const s=strategies.find(s=>s.id===r.strategy);
    openDialog('原始推荐与复盘依据',`<div class="notice blue">原推荐策略 v${r.version} · 当前最新 v${s.version}，复盘沿原版本与快照计算。</div><dl class="facts"><div><dt>推荐时点 / 标的</dt><dd>${r.date} · ${r.name}</dd></div><div><dt>评估时点</dt><dd>2026.10.13 15:00（示例）</dd></div><div><dt>参考成交 / 退出</dt><dd>${r.kind==='normal'?'下一交易日开盘；持有5个交易日后收盘退出':'未按理想价格假定成交'}</dd></div><div><dt>价格与成本</dt><dd>${r.entry==='—'?'参考价缺失':r.entry+' → '+r.current} · 往返总成本0.20%</dd></div><div class="wide"><dt>原始判断</dt><dd>量价结构符合观察条件；不代表确保可成交或一定获利。</dd></div><div class="wide"><dt>复盘结果</dt><dd>${r.kind==='unfilled'?'涨停无法按假设买入：未成交，目标仓位保留现金。窗口内冲高不计为收益。':r.kind==='missing'?'必要历史价格缺失：收益待评估，不补零，不计入可评估样本。':`样例净收益 ${r.gain}，已扣往返总成本。原始推荐判断和证据保持冻结。`}</dd></div></dl><p>执行规则、仓位、复权与基准均需正式确认。此弹窗为假设收益展示，不是实际账户成交记录。</p>`);return;
  }
  if(action==='review-method'){openDialog('复盘收益口径','<p>复盘对已经产生的推荐，在原始策略版本、推荐快照与执行假设下计算到评估时点的假设收益。</p><p>本原型用下一交易日开盘参考成交、持有5个交易日后收盘退出、10%目标仓位、往返总成本0.20%作为示例。未成交保持现金，缺价单列；不能将窗口内最高涨幅作为可实现收益。</p><div class="notice">正式成交时点、退出规则、复权、仓位、成本与基准尚未确认。</div>');return;}
  if(action==='backtest-method'){openDialog('回测方法与限制','<p>回测是在指定历史区间评估策略；每个决策点只使用当时可获得的数据。收益由确定性代码计算，助手负责策略判断与解释。</p><p>历史新闻不可得时不能使用今天的材料重写过去。停牌、涨跌停、缺价、复权和退出延迟需有明确处理口径。</p><p>原型只保存表单假设并展示固定报告样例，不连接数据或计算真实回测结果。</p>');return;}
  if(action==='backtest-evidence'){const r=state.bt;openDialog('回测运行证据',`<dl class="facts"><div><dt>固定策略版本</dt><dd>${escapeHTML(r.name)} v${r.version}</dd></div><div><dt>历史区间</dt><dd>${r.start} — ${r.end}</dd></div><div><dt>参考成交 / 退出</dt><dd>${escapeHTML(r.entry)} / ${escapeHTML(r.exit)}</dd></div><div><dt>成本 / 仓位</dt><dd>${r.cost}% / ${r.position}%</dd></div><div class="wide"><dt>正式运行还需保存</dt><dd>数据快照与决策时点、模型配置、计算脚本版本、智能体判断、不可成交与缺失记录。</dd></div><div class="wide"><dt>本次证据范围</dt><dd>只包含原型表单快照。没有真实行情、模型调用或脚本执行证据。</dd></div></dl>`);return;}
  if(action==='help'){openDialog('Trade Advisor V2 · 第一版原型','<p>依据 issue #3508 组织数据、策略、回测、复盘与推送五项能力。使用态围绕结论与证据；编辑态围绕自然语言、策略包、验证与版本。</p><p>可体验：筛选策略、创建私有草稿、编辑内置策略副本、保存新版本、运行三种结果场景、回测设置与样例报告、快照复盘、订阅启停和投递重试。</p><div class="notice">全部数据、助手、任务与投递均为交互演示。未接通达信或 BA，未实现服务端权限、后台调度、真实回测与消息投递。刷新页面会重置示例状态。</div><p>成交口径、推荐时段、推送渠道、授权范围和旧数据迁移仍待确认。</p>');}
});
document.addEventListener('input',event=>{
  if(event.target.id==='user-search'){const cursor=event.target.selectionStart;state.userQuery=event.target.value;$('#user-table-body').innerHTML=userRows();event.target.setSelectionRange(cursor,cursor);}
  if(event.target.id==='strategy-search'){const cursor=event.target.selectionStart;state.query=event.target.value;render();const input=$('#strategy-search');input.focus();input.setSelectionRange(cursor,cursor);}
  if(event.target.id.startsWith('edit-')){state.validated=false;state.editor.saved=false;const save=$('[data-action="save"]');if(save)save.disabled=true;collectEditor();}
});
document.addEventListener('change',event=>{
  if(event.target.name==='scope-mode'||event.target.name==='scope-industry'){
    const mode=$('input[name="scope-mode"]:checked').value;
    for(const input of document.querySelectorAll('input[name="scope-industry"]'))input.disabled=mode==='all';
    const count=document.querySelectorAll('input[name="scope-industry"]:checked').length;
    $('#scope-count').textContent=mode==='all'?'当前选择：全部行业':`已选择 ${count} 个行业`;
    $('#scope-error').textContent='';
  }
  if(event.target.id==='quick-strategy'){state.selected=event.target.value;$('#quick-version').textContent='v'+selected().version;$('#quick-note').textContent=selected().ready?'取数 → 计算与分析 → 保存结论':'必要数据待核实；缺失时保留失败原因';}
  if(event.target.id==='run-strategy'||event.target.id==='backtest-strategy'){state.selected=event.target.value;if(event.target.id==='run-strategy')render();}
  if(event.target.id==='run-scenario')state.scenario=event.target.value;
  if(event.target.id==='review-filter')$('#review-rows').innerHTML=reviewRows(event.target.value);
});
document.addEventListener('submit',event=>{
  if(handleAccountSubmit(event))return;
  if(event.target.id!=='backtest-form')return;event.preventDefault();if(state.btBusy)return;
  const values=Object.fromEntries(new FormData(event.target));
  if(values.start>=values.end){toast('结束日期需要晚于开始日期');return;}
  const s=strategies.find(s=>s.id===values.strategy);state.btBusy=true;
  const result={...values,name:s.name,version:s.version,failed:!s.ready};
  render();setTimeout(()=>{state.bt=result;state.btBusy=false;render();$('#backtest-result')?.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'start'});toast(result.failed?'必要历史能力缺失，回测未完成':'示例报告已生成；指标为固定设计样例');},1100);
});
$('#detail-dialog').addEventListener('click',event=>{if(event.target===$('#detail-dialog')){const box=event.target.getBoundingClientRect();if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)event.target.close();}});
function loginPage() {
  return `<div class="auth-screen"><section class="auth-story"><a class="brand" href="#login"><span class="brand-mark">b<span>↗</span></span><span>blade<span class="brand-sub">TRADE ADVISOR</span></span></a><div class="auth-story-content"><div class="eyebrow">RESEARCH WITH A STRATEGY</div><h1>让每一次投资判断，<br>都有自己的策略。</h1><p>从想法出发，用数据验证。<br>创建策略、研究机会、回看结果，在一个工作台完成。</p><div class="auth-chart" aria-hidden="true">${chart()}</div><div class="auth-features"><span>私有策略空间</span><span>可追溯的推荐</span><span>独立版本管理</span></div></div><small>Blade Agent 驱动 · 策略研究与交易辅助</small></section><section class="auth-form-area"><div class="auth-card"><div class="eyebrow">WELCOME BACK</div><h2>登录策略工作台</h2><p>使用你的应用账号继续研究。</p><form id="login-form"><label class="field">账号<input name="username" autocomplete="username" placeholder="输入账号" required></label><label class="field">密码<div class="password-field"><input name="password" id="login-password" type="password" autocomplete="current-password" placeholder="输入密码" required><button type="button" class="text-button" data-action="show-password">显示</button></div></label><div class="auth-form-meta"><span>应用账号与智能体授权分别管理</span><button type="button" class="text-button" data-action="forgot-password">忘记密码？</button></div><div id="login-error" class="form-error" role="alert"></div><button class="button primary auth-submit" type="submit">登录 ${icon('arrow')}</button></form><div class="auth-demo"><strong>原型体验账号</strong><p>admin / demo12345678（管理员）<br>trader / demo12345678（普通用户）</p><div class="actions">${button('填入管理员账号','fill-admin')}${button('填入普通用户账号','fill-user')}</div><small>仅演示登录与角色界面，请勿输入真实密码。</small></div><div class="auth-links"><span>首次部署？</span><button class="text-button" data-page="setup">初始化管理员 ↗</button></div></div><small class="auth-bottom">交互原型 · 非真实身份认证 · 无外部网络请求</small></section></div>`;
}
function setupPage() {
  return `<div class="setup-screen"><section class="panel setup-card"><div class="panel-head"><h2>首次使用 · 初始化管理员</h2>${tag('部署入口示意','blue')}</div><div class="panel-body"><p class="form-help" style="margin-bottom:20px">正式服务只在没有用户时开放此入口，初始化成功后关闭。本原型可重复体验。</p><form id="setup-form"><label class="field">初始化凭证<input name="secret" value="demo-bootstrap" required><small>示例凭证：demo-bootstrap；正式凭证由部署端提供。</small></label><div class="spacer"></div><label class="field">管理员账号<input name="username" value="admin" minlength="3" maxlength="64" pattern="[a-zA-Z0-9_.-]{3,64}" required></label><div class="spacer"></div><label class="field">密码<input name="password" type="password" autocomplete="new-password" minlength="12" placeholder="至少12位，仅填写示例密码" required></label><div class="spacer"></div><label class="field">确认密码<input name="confirm" type="password" autocomplete="new-password" required></label><div id="setup-error" class="form-error" role="alert"></div><div class="notice">初始化、凭证检查与密码长度均为表单演示。不会创建真实账号或保存密码。</div><div class="actions"><button class="button primary" type="submit">完成示例初始化</button><button class="button" type="button" data-page="login">返回登录</button></div></form></div></section></div>`;
}
function settingsPage() {
  const tabs=[['account','个人账号'],['assistant','智能体连接'],['notifications','通知偏好'],...(state.role==='admin'?[['system','系统配置']]:[])];
  const c=state.config;
  if(!tabs.some(t=>t[0]===state.settingsTab))state.settingsTab='account';
  let content='';
  if(state.settingsTab==='account')content=`<h3>个人资料</h3><div class="form-row"><label class="field">显示名称<input name="displayName" value="${escapeHTML(displayName())}" maxlength="30" required></label><label class="field">账号<input value="${state.role==='admin'?'admin':'trader'}" disabled></label></div><dl class="facts"><div><dt>角色</dt><dd>${state.role==='admin'?'管理员':'普通用户'}</dd></div><div><dt>当前授权范围</dt><dd>本人策略、推荐与研究结果</dd></div></dl><hr class="divider"><h3>账号安全</h3><p class="form-help" style="margin:12px 0 20px">密码变更与登录会话由正式应用服务管理，和智能体授权相互独立。</p><div class="actions">${button('修改密码','change-password',false,'type="button"')}${button('退出当前账号','logout',false,'type="button"')}</div>`;
  if(state.settingsTab==='assistant')content=`<h3>智能体授权</h3><div class="connection-status"><span class="run-symbol">✦</span><div><strong>${c.assistant?'示例授权已连接':'尚未授权'}</strong><p>应用登录成功后，单独连接你的 Blade Agent 账号。</p></div>${tag(c.assistant?'演示连接':'未连接',c.assistant?'green':'')}</div><label class="field">服务地址<input name="assistantUrl" type="url" value="${escapeHTML(c.assistantUrl||'https://agent.bladeai.com.cn')}" required></label><div class="spacer"></div><label class="field">分析模型<select name="model"><option ${c.model==='平台默认模型'?'selected':''}>平台默认模型</option><option ${c.model==='使用授权账号的模型配置'?'selected':''}>使用授权账号的模型配置</option></select></label><div class="notice blue" style="margin-top:20px">正式连接由公开 SDK 完成，授权绑定当前用户。本原型不收集 API Key 或 Token，也不发起真实授权。</div>${button(c.assistant?'断开示例授权':'连接示例授权','assistant-connect',false,'type="button"')}`;
  if(state.settingsTab==='notifications')content=`<h3>结果通知</h3><div class="subscription"><div class="subscription-text"><h3>站内结果通知</h3><p>仅本人接收推荐结果和执行失败提醒，渠道为原型假设。</p></div><button type="button" class="switch ${c.notify?'on':''}" role="switch" aria-checked="${c.notify}" aria-label="站内结果通知" data-action="toggle-notify"></button></div><hr class="divider"><div class="notice blue">通知偏好与策略订阅分开管理。关闭通知不等于停止策略执行；要停止新推荐，请暂停对应订阅。</div><button type="button" class="text-button" data-page="push">管理推荐订阅 ↗</button>`;
  if(state.settingsTab==='system')content=`<h3>运行资源 · 管理员</h3><div class="form-row"><label class="field">新用户每日运行额度<input name="dailyLimit" type="number" min="0" max="10000" value="${c.dailyLimit}" required></label><label class="field">并发分析任务数<input name="concurrency" type="number" min="1" max="20" value="${c.concurrency}" required></label></div><div class="form-row"><label class="field">任务超时（秒）<input name="timeout" type="number" min="30" max="3600" value="${c.timeout}" required></label><label class="field">调度时区<input value="Asia/Shanghai · 北京时间" disabled></label></div><hr class="divider"><h3>数据与部署</h3><p class="form-help" style="margin:12px 0">通达信授权留在服务端；授权为统一配置还是按用户配置仍待确认。此页仅提供拟定管理入口。</p><div class="actions"><button class="button" type="button" data-page="data">数据连接与能力</button><button class="button" type="button" data-page="users">用户与额度管理</button></div><div class="notice" style="margin-top:20px">资源配置为原型设置，保存不改变真实服务。收益口径、授权范围、推送渠道及旧数据迁移仍需单独确认。</div>`;
  return pageHeading('PREFERENCES & ADMINISTRATION','配置中心','管理个人账号、智能体连接与应用运行配置。')+`<div class="settings-layout"><aside class="panel settings-nav">${tabs.map(([id,label])=>`<button class="settings-tab ${state.settingsTab===id?'active':''}" data-action="settings-tab" data-tab="${id}">${label}${icon('arrow')}</button>`).join('')}</aside><section class="panel"><div class="panel-head"><h2>${tabs.find(t=>t[0]===state.settingsTab)[1]}</h2>${tag('当前页面会话内有效')}</div><form id="settings-form" class="panel-body settings-form">${content}<hr class="divider"><div class="actions"><button class="button primary" type="submit">保存配置</button><span class="form-help">仅保存示例状态，刷新会重置配置</span></div></form></section></div>`;
}
function userRows() {
  return state.users.filter(u=>(state.userFilter==='all'||(state.userFilter==='enabled'?!u.disabled:u.disabled))&&`${u.username} ${u.name}`.includes(state.userQuery)).map(u=>`<tr><td><strong>${escapeHTML(u.name)}</strong><small>${escapeHTML(u.username)} ${u.id==='admin'?'· 当前账号':''}</small></td><td>${tag(u.role==='admin'?'管理员':'普通用户',u.role==='admin'?'blue':'')}</td><td class="num">${u.quota} 次 / 日</td><td>${tag(u.disabled?'已禁用':'正常',u.disabled?'red':'green')}</td><td>${u.last}</td><td><div class="actions"><button class="text-button" data-action="edit-user" data-id="${u.id}">编辑</button><button class="text-button" data-action="toggle-user" data-id="${u.id}" ${u.id==='admin'?'disabled':''}>${u.disabled?'启用':'禁用'}</button><button class="text-button" data-action="reset-user" data-id="${u.id}">重置密码</button></div></td></tr>`).join('')||'<tr><td colspan="6">没有匹配的用户。</td></tr>';
}
function usersPage() {
  if(state.role!=='admin')return pageHeading('ACCESS RESTRICTED','仅管理员可访问','普通用户可以在配置中心管理自己的账号。', '<button class="button" data-page="settings">个人配置</button>');
  return pageHeading('USER ADMINISTRATION','用户管理','管理应用账号、角色与运行额度。用户的私有策略与研究内容不在此处展示。',button(`${icon('plus')} 创建用户`,'create-user',true))+`<div class="metrics">${metric('应用用户',state.users.length,'人','应用账号与智能体授权分开管理','◇')}${metric('正常账号',state.users.filter(u=>!u.disabled).length,'人','启用状态 · 示例','✓')}${metric('管理员',state.users.filter(u=>u.role==='admin'&&!u.disabled).length,'人','保留至少一个有效管理员','♧')}${metric('已禁用',state.users.filter(u=>u.disabled).length,'人','正式服务需同时撤销凭据与任务','!')}</div><div class="notice blue">账号管理仅涉及身份、状态与额度。管理员不能通过此页查看其他用户的私有策略、脚本、对话、附件或结果。</div><section class="panel"><div class="panel-head"><h2>用户列表</h2><div class="actions"><div class="tabs">${[['all','全部'],['enabled','正常'],['disabled','已禁用']].map(([id,label])=>`<button class="tab ${state.userFilter===id?'active':''}" data-action="user-filter" data-filter="${id}">${label}</button>`).join('')}</div><label class="search"><span>⌕</span><input id="user-search" value="${escapeHTML(state.userQuery)}" placeholder="搜索名称或账号" aria-label="搜索用户"></label></div></div><div class="table-scroll"><table><thead><tr><th>用户 / 账号</th><th>角色</th><th>运行额度</th><th>状态</th><th>最近登录（示例）</th><th>操作</th></tr></thead><tbody id="user-table-body">${userRows()}</tbody></table></div></section>`;
}
function userDialog(user) {
  openDialog(user?'编辑用户':'创建用户',`<form id="user-form"><div class="form-row"><label class="field">账号<input name="username" value="${escapeHTML(user?.username||'')}" pattern="[a-zA-Z0-9_.-]{3,64}" minlength="3" maxlength="64" ${user?'disabled':''} required></label><label class="field">显示名称<input name="name" value="${escapeHTML(user?.name||'')}" maxlength="30" required></label></div><div class="form-row"><label class="field">角色<select name="role" ${user?.id==='admin'?'disabled':''}><option value="user" ${user?.role!=='admin'?'selected':''}>普通用户</option><option value="admin" ${user?.role==='admin'?'selected':''}>管理员</option></select></label><label class="field">每日运行额度<input name="quota" type="number" min="0" max="10000" value="${user?.quota??state.config.dailyLimit}" required></label></div>${!user?'<label class="field">初始密码<input name="password" type="password" autocomplete="new-password" minlength="12" placeholder="至少12位，仅填写示例密码" required></label><div class="spacer"></div>':''}<div class="notice blue">只演示账号属性管理，不读取私有研究内容。初始密码不会存储，新增账号不接入真实登录服务。</div><div id="user-error" class="form-error" role="alert"></div></form>`,`${button('取消','close-dialog')}${button('保存用户','save-user',true,user?`data-id="${user.id}"`:'')}`);
}
function setDemoRole(role) {
  state.role=role;try{sessionStorage.setItem('trade-advisor-demo-role',role);}catch{}
  navigate('strategies');
}
function handleAccountAction(action,el) {
  if(action==='fill-admin'||action==='fill-user') { const f=$('#login-form');f.elements.username.value=action==='fill-admin'?'admin':'trader';f.elements.password.value='demo12345678';return true; }
  if(action==='show-password'){const input=$('#login-password');input.type=input.type==='password'?'text':'password';el.textContent=input.type==='password'?'显示':'隐藏';return true;}
  if(action==='forgot-password'){openDialog('找回账号密码','<p>请联系应用管理员重置密码。应用账号和 Blade Agent 账号分别管理。</p><p>当前原型可使用公开体验密码 demo12345678。此处不发送邮件或收集真实账号信息。</p>');return true;}
  if(action==='logout'){try{sessionStorage.removeItem('trade-advisor-demo-role');}catch{}location.hash='login';location.reload();return true;}
  if(action==='settings-tab'){state.settingsTab=el.dataset.tab;render();return true;}
  if(action==='assistant-connect'){state.config.assistant=!state.config.assistant;render();toast(state.config.assistant?'示例智能体授权已连接':'示例智能体授权已断开');return true;}
  if(action==='toggle-notify'){state.config.notify=!state.config.notify;render();return true;}
  if(action==='change-password'){openDialog('修改密码 · 表单演示','<form id="password-form"><label class="field">当前密码<input name="current" type="password" autocomplete="current-password" required></label><div class="spacer"></div><label class="field">新密码<input name="next" type="password" autocomplete="new-password" minlength="12" required></label><div class="spacer"></div><label class="field">确认新密码<input name="confirm" type="password" autocomplete="new-password" required></label><p>仅填写示例密码，不会保存或发送任何密码。</p><div id="password-error" class="form-error" role="alert"></div></form>',`${button('取消','close-dialog')}${button('确认示例修改','save-password',true)}`);return true;}
  if(action==='save-password'){const f=$('#password-form');if(!f.reportValidity())return true;if(f.elements.next.value!==f.elements.confirm.value){$('#password-error').textContent='两次输入的新密码不一致';return true;}$('#detail-dialog').close();toast('密码表单检查通过，未变更真实账号');return true;}
  if(!['create-user','edit-user','save-user','toggle-user','confirm-disable','reset-user','confirm-reset','user-filter'].includes(action))return false;
  if(state.role!=='admin'){toast('该操作仅向管理员展示');return true;}
  const user=state.users.find(u=>u.id===el.dataset.id);
  if(action==='user-filter'){state.userFilter=el.dataset.filter;render();}
  if(action==='create-user'||action==='edit-user')userDialog(user);
  if(action==='save-user'){
    const f=$('#user-form');if(!f.reportValidity())return true;
    const data=Object.fromEntries(new FormData(f));
    if(!user&&state.users.some(u=>u.username===data.username)){$('#user-error').textContent='该账号已存在';return true;}
    if(user)Object.assign(user,{name:data.name,role:user.id==='admin'?'admin':data.role,quota:Number(data.quota)});
    else state.users.push({id:'user-'+Date.now(),username:data.username,name:data.name,role:data.role,quota:Number(data.quota),disabled:false,last:'尚未登录'});
    $('#detail-dialog').close();render();toast('示例用户属性已保存，未创建真实账号');
  }
  if(action==='toggle-user'){
    if(user.id==='admin'){toast('不能禁用当前管理员');return true;}
    if(user.disabled){user.disabled=false;render();toast('示例账号已启用');}
    else openDialog('禁用此账号？',`<p>将禁用 ${escapeHTML(user.name)}（${escapeHTML(user.username)}）。</p><p>正式服务应撤销登录及工具凭据、阻止新运行与后台推荐，保留其原有私有数据。本原型只修改状态。</p>`,`${button('取消','close-dialog')}${button('确认禁用','confirm-disable',true,`data-id="${user.id}"`)}`);
  }
  if(action==='confirm-disable'){user.disabled=true;$('#detail-dialog').close();render();toast('示例账号已禁用');}
  if(action==='reset-user')openDialog('重置用户密码',`<p>为 ${escapeHTML(user.name)} 发起密码重置演示。</p><p>正式服务需生成临时密码或重置凭证并撤销旧会话；此原型不生成、保存或发送真实密码。</p>`,`${button('取消','close-dialog')}${button('确认重置演示','confirm-reset',true)}`);
  if(action==='confirm-reset'){$('#detail-dialog').close();toast('密码重置流程已演示，未修改真实密码');}
  return true;
}
function handleAccountSubmit(event) {
  const form=event.target;
  if(!['login-form','setup-form','settings-form','user-form','password-form'].includes(form.id))return false;
  event.preventDefault();
  if(!form.reportValidity())return true;
  const v=Object.fromEntries(new FormData(form));
  if(form.id==='login-form') {
    if(!['admin','trader'].includes(v.username)||v.password!=='demo12345678'){$('#login-error').textContent='账号或密码不正确，请使用下方的原型体验账号。';return true;}
    setDemoRole(v.username==='admin'?'admin':'user');toast('已进入演示工作区，未执行真实身份认证');
  }
  if(form.id==='setup-form'){
    if(v.secret!=='demo-bootstrap'||v.password!==v.confirm){$('#setup-error').textContent=v.secret!=='demo-bootstrap'?'示例初始化凭证不正确':'两次输入的密码不一致';return true;}
    navigate('login');toast('示例初始化完成。请使用公开管理员体验账号登录。');
  }
  if(form.id==='settings-form'){
    if(state.settingsTab==='system'&&state.role!=='admin')return true;
    if(v.displayName!==undefined)state.config[state.role==='admin'?'displayName':'userDisplayName']=v.displayName;
    for(const key of ['assistantUrl','model'])if(v[key]!==undefined)state.config[key]=v[key];
    for(const key of ['dailyLimit','concurrency','timeout'])if(v[key]!==undefined)state.config[key]=Number(v[key]);
    render();toast('配置已保存到当前页面会话，未修改真实服务');
  }
  return true;
}
window.addEventListener('hashchange',()=>{render();window.scrollTo({top:0});});
render();

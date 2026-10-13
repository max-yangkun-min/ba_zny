import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import ts from 'typescript';
import { pathToFileURL } from 'node:url';
await fs.mkdir(new URL('../.verify/', import.meta.url), {recursive:true});
const dir = await fs.mkdtemp(new URL('../.verify/logic-', import.meta.url));
async function compile(src, name) {
  const code = ts.transpileModule(await fs.readFile(new URL(src, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const path = `${dir}/${name}.mjs`; await fs.writeFile(path, code);
  return import(pathToFileURL(path));
}
try {
  const { assessHighRisk } = await compile('../src/utils/highRisk.ts', 'highRisk');
  const { buildSixDimRows, buildScoreSnapshot } = await compile('../src/components/PickDetail.tsx', 'scores');
  const now = new Date('2026-09-30T06:35:30Z');
  const q = { code: '600519', last: 10, high: 10.01, prev_close: 10, time: '20260930143520' };
  const points = [{t:'1434',price:10,vol:100,amount:1000}, {t:'1435',price:12,vol:300,amount:3600}];
  const context = {now, tradingDays:['2026-09-30'], calendarFetchedAt:now.getTime(), intraday:{date:'2026-09-30',sourceTime:'20260930143500',vwapValid:true,code:'600519'}};
  assert.equal(assessHighRisk(q,points,undefined,context).vwap, 11.5);
  assert.equal(assessHighRisk(q,points.map(p=>({...p,amount:null})),undefined,context).vwap, null);
  assert.equal(assessHighRisk(q,[{...points[0],amount:Infinity}],undefined,context).vwap, null);
  for (const ctx of [
    {...context,now:new Date('2026-09-30T06:37:00Z')},
    {...context,now:new Date('2026-09-30T06:35:00Z')},
    {...context,now:new Date('2026-09-30T07:01:00Z')},
    {...context,tradingDays:[]},
    {...context,intraday:{...context.intraday,code:'000001'}},
    {...context,intraday:{...context.intraday,sourceTime:'20260929143500'}},
    {...context,calendarFetchedAt:now.getTime()-300001},
  ]) {
    const r=assessHighRisk({...q,high:15},points,undefined,ctx);
    assert.equal(r.state,'stale'); assert.equal(r.reasons.length,0); assert(!r.signals.some(s=>s.hit&&s.key!=='stale'));
  }
  assert.equal(assessHighRisk(null,points,undefined,context).state,'stale');
  const empty=buildSixDimRows({}); assert.equal(empty.total,null); assert.equal(empty.validCount,0);
  const partial={six_dim:{tech:{score:20,hits:[]},fund:{score:null,hits:[]},news:{score:NaN,hits:[]}}};
  assert.equal(buildSixDimRows(partial).total,20); assert.equal(buildScoreSnapshot(partial).valid_dims,1);
  assert.equal(buildScoreSnapshot({gap_prob:56}).six_total,null);
  // Slow Skill loading must never expose a template as an editable real record.
  const { loadedSkill, needsShortPromptConfirmation } = await compile('../src/utils/skillEdit.ts', 'skillEdit');
  const originalSkill = { id: 'real-skill', prompt: '原'.repeat(14180) };
  assert.equal(loadedSkill(originalSkill, true, null), null);
  assert.equal(loadedSkill(undefined, false, null), null);
  assert.equal(loadedSkill(originalSkill, false, '加载失败'), null);
  assert.equal(loadedSkill(originalSkill, false, null), originalSkill);
  assert.equal(needsShortPromptConfirmation(originalSkill.prompt, '短'.repeat(142)), true);
  assert.equal(needsShortPromptConfirmation(originalSkill.prompt, ''), true);
  assert.equal(needsShortPromptConfirmation(originalSkill.prompt, '原'.repeat(7090)), false);
  assert.equal(needsShortPromptConfirmation(originalSkill.prompt, originalSkill.prompt), false);
  const { loadBaUrl, DEFAULT_BA_URL } = await compile('../src/utils/bladeUrl.ts', 'bladeUrl');
  let savedUrl = 'http://beta.bladeai.com.cn:8020/';
  globalThis.localStorage = {getItem: () => savedUrl, setItem: (_, v) => {savedUrl=v;}};
  assert.equal(loadBaUrl().value, DEFAULT_BA_URL); assert.equal(savedUrl, DEFAULT_BA_URL);
  savedUrl='https://custom.example.com'; assert.equal(loadBaUrl().value,savedUrl);
  savedUrl=''; assert.equal(loadBaUrl().value,'https://agent.bladeai.com.cn');
  const { authorizeInterpretation, applyInterpretation, interpretationError } = await compile('../src/utils/interpretation.ts', 'interpretation');
  let logged=false, popups=0;
  const fakeClient={hasToken:()=>logged,auth:{login:async()=>{popups++; logged=true;}}};
  assert.equal(await authorizeInterpretation(fakeClient,false),false); assert.equal(popups,0);
  assert.equal(await authorizeInterpretation(fakeClient,true),true); assert.equal(popups,1);
  assert.equal(await authorizeInterpretation(fakeClient,false),true); assert.equal(popups,1);
  const rule={action:'BUY',summary:'规则结论',picks:[{code:'600001',gap_prob:72,six_dim:{tech:{score:20}},score_snapshot:{six_total:61},reasons:['规则依据']},{code:'600002',gap_prob:68}]};
  const model={action:'空仓',picks:[{code:'600002',gap_prob:99,reasons:['模型文字']},{code:'600001',gap_prob:0,six_dim:{tech:{score:0}},reasons:['解读']},{code:'999999'}],summary:'模型观点'};
  const before=JSON.stringify(rule); const enriched=applyInterpretation(rule,model,'完整回复');
  assert.equal(JSON.stringify(rule),before); assert.equal(enriched.action,'BUY'); assert.equal(enriched.summary,'规则结论');
  assert.deepEqual(enriched.picks.map(({ai_interpretation,...p})=>p),rule.picks);
  assert.equal(enriched.picks[0].ai_interpretation,'解读');
  assert.match(interpretationError(new TypeError('Failed to fetch')),/跨域/);
  assert.match(interpretationError(new Error('180s 超时')),/超时/);
  console.log('PASS: Blade地址迁移、自动解读不弹登录、显式授权、恶意模型不改选股排序分数概率');
  console.log('PASS: Skill加载门禁、真实记录就绪、短正文覆盖确认阈值');
  console.log('PASS: VWAP量额/缺值/非有限值、过期/未来/休市/错误代码/旧分时/日历TTL禁信号、六维缺失及概率独立');
} finally { await fs.rm(dir,{recursive:true,force:true}); }

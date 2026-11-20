export default function ({ event }) {
  const p = event && event.payload;
  const allowed = ['财务', '法务', '市场', '产品', '用户代言人', '唱反调'];
  const roles = ['成本与内控', '责任与合规边界', '沟通与增长', '流程与试点落地', '一线负担与体验', '挑战隐含假设'];
  const clean = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
  if (!p || !/^[a-zA-Z0-9_-]{8,80}$/.test(p.room_id || '') || !/^[a-zA-Z0-9_-]{8,100}$/.test(p.request_id || '')) return { match: false };
  const seats = allowed.filter(s => Array.isArray(p.seats) && p.seats.includes(s));
  const expected = seats.filter(s => Array.isArray(p.expected) && p.expected.includes(s));
  const round = p.round;
  const title = clean(p.title, 160).trim(), background = clean(p.background, 6000), text = clean(p.text, 4000), sent = clean(p.sent_at, 40);
  if (!title || seats.length < 2 || !expected.length || !Number.isInteger(round) || round < 1 || round > 10000 || !['seat','clerk'].includes(p.action)) return { match: false };
  const seat = p.action === 'clerk' ? 'clerk' : p.seat;
  if (seat !== 'clerk' && !expected.includes(seat)) return { match: false };
  const previous = {};
  for (const k of ['consensus','disagreements','todos','questions','summary']) previous[k] = clean(p.previous && p.previous[k], 2000);
  const speeches = (Array.isArray(p.speeches) ? p.speeches : []).filter(s => s && seats.includes(s.seat) && Number.isInteger(s.round) && s.round <= round && (seat !== 'clerk' || s.round === round)).slice(-24).map(s => ({席位:s.seat,轮次:'第 '+s.round+' 轮',发言:clean(s.text,1600),立场:clean(s.stance,80)}));
  let data, id, collection;
  if (seat === 'clerk') {
    if (!expected.every(s => speeches.some(v => v.席位 === s))) return { match: false };
    // 一轮一条结论，后轮不会覆盖旧轮；议题和用户原话已由席位记录持久化。
    collection = 'conclusions'; id = p.room_id + '-r' + round;
    data = {room_id:p.room_id,round,request_id:p.request_id,part:2,consensus:'',disagreements:'',todos:'',questions:'',summary:''};
  } else {
    collection = 'speeches'; id = p.room_id + '-r' + round + '-' + seat;
    data = {room_id:p.room_id,seat,stance:'',text:'',round,seq:0,request_id:p.request_id,title,background,seats:seats.join('，'),expected:expected.join('，'),user_text:text,sent_at:sent};
  }
  const material = {};
  if (seat === 'clerk') {
    material.议题累计结论 = {共识:previous.consensus,分歧:previous.disagreements,待办:previous.todos,仍需信息:previous.questions,摘要:previous.summary};
    material.发言 = speeches;
  } else {
    if (speeches.length) material.发言 = speeches;
    if (Object.values(previous).some(Boolean)) material.议题累计结论 = {共识:previous.consensus,分歧:previous.disagreements,待办:previous.todos,仍需信息:previous.questions,摘要:previous.summary};
  }
  const instruction = seat === 'clerk'
    ? '书记员：重写当前最重要的五栏，不追加长文。共识、分歧、仍需信息各最多3条，每条一句话约15词内；待办最多3条，事项｜某席位（建议）｜日期待确认；摘要40词内。各栏用换行字符串，无内容写暂无。保留未决分歧，单席未参与不表示撤回。'
    : '本轮指定'+seat+'：'+roles[allowed.indexOf(seat)]+'。text为60词内的发言，stance为一个立场标签（4词内）；议题与用户原话在调用参数中。';
  return {match:true,tag:'roundtable:' + p.room_id + ':' + seat,vars:{title,seat:seat==='clerk'?'书记员':seat},
    message:'【圆桌讨论室投递 v2.3】\n第 '+round+' 轮。'+instruction+'不需要长时间推敲，直接给出简短结论并立即保存。补全内容字段后直接lazy_tool_run一次，其他参数原样保留。'+(Object.keys(material).length?'\n讨论材料：'+JSON.stringify(material):'')+'\n调用参数：'+JSON.stringify({tool:'pack:roundtable/'+collection+'/pack_records_upsert',arguments:{id,data}})};
}

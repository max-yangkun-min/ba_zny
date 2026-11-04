import { useState } from 'react';
import type { Blueprint, PageDef, WorkItem } from './types';
import { deriveBaton } from '../shared/blueprint';
import {
  BIG_DEALS, CAL_EVENTS, FUNNEL, GANTT_LINES, HEALTH_ROWS, LIST_ROWS, QUOTE_LINES,
  RADAR_CUSTOMERS, RADAR_KEYS, RADAR_MATRIX,
} from './mock';
import { Baton, Prob, SectionHeader, Spark, STATIC_BATONS } from './ui';

const TONE: Record<string, string> = { red: '#CF5326', amber: '#E59A00', green: '#14885A' };

export function PageView({ page, items, blueprint, onOpen }: { page: PageDef; items: WorkItem[]; blueprint: Blueprint; onOpen: (id: string) => void }) {
  if (page.kind === 'kanban') return <Kanban items={items} blueprint={blueprint} onOpen={onOpen} />;
  if (page.kind === 'table') return <Health />;
  if (page.kind === 'calendar') return <Calendar />;
  if (page.kind === 'dashboard') return <Dashboard />;
  if (page.kind === 'document') return <Quote onOpen={onOpen} />;
  if (page.kind === 'matrix') return <Radar />;
  if (page.kind === 'list') return <List />;
  if (page.kind === 'chat') return <Conversation />;
  return <Gantt />;
}

function Kanban({ items, blueprint, onOpen }: { items: WorkItem[]; blueprint: Blueprint; onOpen: (id: string) => void }) {
  const stages = blueprint.flow.stages.filter(stage => stage.board === 'pipeline').sort((a, b) => a.order - b.order);
  return (
    <div className="board">
      <SectionHeader
        title="线索看板"
        tags={['来自蓝图']}
        source="企业邮箱 · 官网留言 · 企业微信 → 助手去重并写回 CRM"
      />
      <div className="cols">
        {stages.map(stage => {
          const list = items.filter(item => item.stageId === stage.id);
          return (
            <div className="col" key={stage.id}>
              <div className="chd"><span>{stage.name}</span><span className="num">{list.length}</span></div>
              {list.map(item => (
                <button className="card" key={item.id} onClick={() => onOpen(item.id)}>
                  <div className="t">{item.title}</div>
                  <div className="s">{item.source}</div>
                  {item.message ? <div className="msg">“{item.message}”</div> : null}
                  {item.facts?.length ? (
                    <div className="facts">
                      {item.facts.map(fact => <div key={fact.label}><b>{fact.label}</b>{fact.text}</div>)}
                    </div>
                  ) : null}
                  {item.next ? <div className="nx">{item.next}</div> : null}
                  <div className="ft">
                    <Baton baton={deriveBaton(item, blueprint)} run={deriveBaton(item, blueprint).kind === 'agent'} />
                    {item.probability !== undefined ? <Prob value={item.probability} /> : null}
                  </div>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Health() {
  return (
    <div className="board">
      <SectionHeader
        title="客户健康表"
        tags={['表格', '来自蓝图']}
        source="CRM 合同与回款 · 设备运行数据 · 售后工单 · 往来邮件 → 按风险排序"
      />
      <table className="ht">
        <thead>
          <tr>
            <th>客户</th><th>健康度</th><th>近 12 周设备用量</th><th>合同 / 维保</th><th>助手建议的下一步</th><th>现在</th>
          </tr>
        </thead>
        <tbody>
          {HEALTH_ROWS.map(row => (
            <tr key={row.name}>
              <td><b>{row.name}</b><span>{row.note}</span></td>
              <td><span className="hd-dot" style={{ background: TONE[row.tone] }} />{row.label}</td>
              <td><Spark values={row.usage} color={TONE[row.tone]} /></td>
              <td>{row.contract}</td>
              <td>{row.advice}</td>
              <td><Baton baton={STATIC_BATONS[row.baton]} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Calendar() {
  const days = ['周一 10/26', '周二 10/27', '周三 10/28', '周四 10/29', '周五 10/30'];
  return (
    <div className="board">
      <SectionHeader title="本周日程" tags={['日程']} source="助手约好的会，和它建议的拜访时段（虚线框，点一下就去约）" />
      <div className="cal">
        <div className="cal-h" />
        {days.map(day => <div className="cal-h" key={day}>{day}</div>)}
        <div className="cal-t">
          {[9, 10, 11, 12, 13, 14, 15, 16, 17].map(hour => <span key={hour}>{hour}:00</span>)}
        </div>
        {days.map((day, index) => (
          <div className="cal-d" key={day}>
            {CAL_EVENTS.filter(event => event.day === index).map(event => (
              <div
                className={`cev ${event.kind}`}
                key={event.title}
                style={{ top: (event.hour - 9) * 46, height: event.hours * 46 - 4 }}
              >
                <b>{event.title}</b>
                <span>{event.note}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function Dashboard() {
  return (
    <div className="board">
      <SectionHeader title="我的业绩" tags={['仪表盘']} source="CRM 商机与回款 · 每天早上 8 点更新" />
      <div className="pf">
        <div className="pf-k">
          <div><span>Q4 目标</span><b className="num">600 万</b></div>
          <div><span>已完成</span><b className="num">412 万</b><i className="pbar"><i style={{ width: '69%' }} /></i></div>
          <div><span>助手预测</span><b className="num agent">588 万</b><small>差 12 万</small></div>
        </div>
        <div className="pf-f">
          <h4>商机漏斗</h4>
          {FUNNEL.map(row => (
            <div className="fn" key={row.label}>
              <span>{row.label}</span><i style={{ width: `${row.width}%` }} /><b className="num">{row.value}</b>
            </div>
          ))}
        </div>
        <div className="pf-d">
          <h4>决定这个季度的 3 单</h4>
          {BIG_DEALS.map(deal => (
            <div className="pd" key={deal.title}>
              <b>{deal.title}</b><span className="num">{deal.amount}</span>
              <Prob value={deal.probability} /><em>{deal.note}</em>
            </div>
          ))}
          <p>这 3 单都拿下，季度完成率 <b className="num">102%</b>。</p>
        </div>
      </div>
    </div>
  );
}

function Quote({ onOpen }: { onOpen: (id: string) => void }) {
  return (
    <div className="board">
      <SectionHeader title="报价单 QT-2610-0187" tags={['单据']} source="恒信精密 · 张工 · 检测设备 6 台 · 助手根据 CRM 商机和价格表生成" />
      <table className="qt">
        <thead>
          <tr><th>项目</th><th>数量</th><th>单价（万）</th><th>小计（万）</th></tr>
        </thead>
        <tbody>
          {QUOTE_LINES.map(line => (
            <tr key={line.name}>
              <td>{line.name}</td><td>{line.count}</td>
              <td className="num">{line.unit}</td><td className="num">{line.total}</td>
            </tr>
          ))}
          <tr className="sm"><td colSpan={3}>标价合计</td><td className="num">49.30</td></tr>
          <tr className="sm"><td colSpan={3}>折扣 5%（老客户，规则允许 8% 以内）</td><td className="num">−2.50</td></tr>
          <tr className="tot"><td colSpan={3}>报价</td><td className="num">46.80</td></tr>
        </tbody>
      </table>
      <div className="qchk">
        <div><span>毛利率</span><b className="num ok">31%</b><em>公司底线 25%，通过</em></div>
        <div><span>交期</span><b className="num">6 周</b><em>已查排产</em></div>
        <div><span>付款</span><b>3-6-1</b><em>与上次合同一致</em></div>
      </div>
      <div className="hand" style={{ marginTop: 14 }}>
        <div className="why">要授权 · 报价超过 30 万，需要你本人确认（蓝图规则）</div>
        <div className="acts" style={{ marginTop: 8 }}>
          <button className="btn you" onClick={() => onOpen('hx')}>确认并发送</button>
          <button className="btn">改一下</button>
        </div>
      </div>
    </div>
  );
}

function Radar() {
  const [selected, setSelected] = useState<[number, number]>([0, 0]);
  const customer = RADAR_CUSTOMERS[selected[0]];
  const matched = RADAR_MATRIX[selected[0]][selected[1]];
  return (
    <div className="board">
      <SectionHeader title="机会雷达" tags={['矩阵', '新']} mine source="触发：公司发新品、客户行业出新规 · 范围：你负责的 41 家客户（显示前 8 家）" />
      <div className="mx-wrap">
        <div className="mx">
          <div />
          {RADAR_KEYS.map(key => <div className="mx-h" key={key}>{key}</div>)}
          {RADAR_CUSTOMERS.map((name, row) => (
            <div key={name} style={{ display: 'contents' }}>
              <div className="mx-r">{name}</div>
              {RADAR_MATRIX[row].map((value, column) => (
                <button
                  key={`${row}-${column}`}
                  className={`mx-c${selected[0] === row && selected[1] === column ? ' sel' : ''}`}
                  style={{ background: `rgba(50,71,209,${(value / 100) * 0.85 + 0.05})`, color: value > 55 ? '#fff' : '#15202A', border: 0 }}
                  onClick={() => setSelected([row, column])}
                >
                  {value}
                </button>
              ))}
            </div>
          ))}
        </div>
        <div className="mx-d">
          <span className="tag new">匹配 {matched}</span>
          <h4>{customer} × {RADAR_KEYS[selected[1]]}</h4>
          <ul>
            <li>三季度新增两条极片产线，在用设备已 5 年</li>
            <li>上次采购负责人仍在任，去年见过两次</li>
            <li>HX-5 的极片检测正对新产线的验收要求</li>
          </ul>
          <div className="draft" style={{ fontSize: 14 }}>
            陈总您好，听说天择新的两条极片产线已经投产了……我们这周刚发布的 HX-5 专门做极片缺陷检测，想约您 20 分钟聊聊验收标准。
          </div>
          <div className="acts">
            <button className="btn you sm">确认并发出</button>
            <button className="btn sm">改一下</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function List() {
  return (
    <div className="board">
      <SectionHeader title="工单队列" tags={['列表']} source="工单系统 · 设备运行数据 → 按 SLA 与紧急程度排序" />
      <div className="lst">
        {LIST_ROWS.map((row, index) => (
          <div className={`row${index === 0 ? ' on' : ''}`} key={row.title}>
            <b>{row.name}</b><span>{row.title}</span><em>{row.note}</em><Baton baton={STATIC_BATONS[row.baton]} />
          </div>
        ))}
      </div>
    </div>
  );
}

function Conversation() {
  const threads = [
    { name: '宁波港湾 · 刘经理', note: '巡检机器人离线 2 次', active: true },
    { name: '中通冷链 · 李总', note: '温控数据导出失败', active: false },
    { name: '杭州云杉 · 采购', note: '发票抬头要改', active: false },
  ];
  return (
    <div className="board">
      <SectionHeader title="客户对话" tags={['对话']} source="企业微信 · 工单系统 → 助手起草，人工确认后发出" />
      <div className="conv">
        <div className="conv-list">
          {threads.map(thread => (
            <div className={`conv-item${thread.active ? ' on' : ''}`} key={thread.name}>
              <b>{thread.name}</b>
              <span>{thread.note}</span>
            </div>
          ))}
        </div>
        <div className="conv-thread">
          <div className="conv-msg them"><b>刘经理</b><p>今天上午巡检机器人又离线了两次，堆场那边很着急。</p></div>
          <div className="conv-msg ai">
            <b>助手起草 · 等吴悦确认</b>
            <p>查了设备日志：两次离线都发生在 3 号基站切换时，是上周固件的已知问题。工程师可以今天 16:00 远程升级，大约 20 分钟，期间机器人暂停巡检。</p>
            <div className="conv-ref">设备运行数据 · 宁波港湾 R-07 · 今天 09:12、10:47</div>
          </div>
          <div className="acts"><button className="btn you sm">确认发送</button><button className="btn sm">改一下</button></div>
        </div>
      </div>
    </div>
  );
}

function Gantt() {
  const days = ['周一', '周二', '周三', '周四', '周五', '周六'];
  return (
    <div className="board">
      <SectionHeader title="11 月第 1 周 · 排产" tags={['甘特图']} source="自研 MES · 物料齐套 · 设备运行数据 → 有冲突时交给人定" />
      <div className="gt">
        <div />
        {days.map(day => <div className="gt-h" key={day}>{day}</div>)}
        {GANTT_LINES.map(line => (
          <div key={line.line} style={{ display: 'contents' }}>
            <div className="gt-l">{line.line}</div>
            <div className="gt-row">
              {line.blocks.map(block => (
                <div
                  className={`gb ${block.tone}`}
                  key={block.label}
                  style={{ left: `${(block.start / 6) * 100}%`, width: `${(block.span / 6) * 100}%` }}
                >
                  {block.label}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

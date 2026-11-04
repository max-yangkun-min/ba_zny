import { useRef, useState } from 'react';
import type { Blueprint, ChatMessage, PageDef, WorkItem } from './types';
import { deriveBaton, ruleOf } from '../shared/blueprint';
import { PageView } from './Boards';
import { Drawer } from './Drawer';

interface DeskProps {
  name: string;
  blueprint: Blueprint;
  pages: PageDef[];
  items: WorkItem[];
  onApprove: (id: string) => void;
  onAddRadar: () => void;
  onExternalConfirm: (itemId: string, chainId: string, nodeId: string) => void;
}

export function Desk({ name, blueprint, pages, items, onApprove, onAddRadar, onExternalConfirm }: DeskProps) {
  const [activePage, setActivePage] = useState('lead');
  const [view, setView] = useState<'pages' | 'turn'>('pages');
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [input, setInput] = useState('');
  const [toast, setToast] = useState('');
  const [radarCreated, setRadarCreated] = useState(pages.some(page => page.kind === 'matrix'));
  const [pinged, setPinged] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const showToast = (text: string) => {
    setToast(text);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(''), 2400);
  };

  const batons = items.map(item => deriveBaton(item, blueprint));
  const counts = {
    you: batons.filter(baton => baton.side === 'us' && baton.kind === 'human').length,
    agent: batons.filter(baton => baton.side === 'us' && baton.kind === 'agent').length,
    wait: batons.filter(baton => baton.side === 'them').length,
  };
  const page = pages.find(item => item.id === activePage) ?? pages[0];
  const drawerItem = items.find(item => item.id === drawerId) ?? null;
  const approvals = items.filter(item => {
    const baton = deriveBaton(item, blueprint);
    return baton.side === 'us' && baton.kind === 'human';
  });

  const addMessage = (message: ChatMessage) => setMessages(current => [...current, message]);
  const say = (text: string, extra?: ChatMessage['extra']) =>
    addMessage({ id: crypto.randomUUID(), role: 'ai', text, extra });

  const send = () => {
    const text = input.trim();
    if (!text) return;
    addMessage({ id: crypto.randomUUID(), role: 'me', text });
    setInput('');
    setSheetOpen(true);
    setPinged(false);
    window.setTimeout(() => {
      if (/新品|新规|行业/.test(text)) {
        say('明白，我会这样做：');
        addMessage({
          id: crypto.randomUUID(),
          role: 'ai',
          text: '',
          extra: 'rule',
        });
        addMessage({
          id: crypto.randomUUID(),
          role: 'ai',
          text: '要给你建一个「机会雷达」看板吗？',
          options: [{ id: 'radar', label: '建这个看板' }, { id: 'no', label: '先不用' }],
        });
        return;
      }
      if (/恒信|试点|邀请/.test(text)) {
        say('好。4 封试点邀请已起草，恒信精密我直接约张工；周五前把确定的时间告诉你和许诺。邀请发出前需要你过一眼，已放进「轮到我」。');
        return;
      }
      say('收到。我会先把相关的客户、事项和依据查一遍，需要你拍板的时候放进「轮到我」。');
    }, 650);
  };

  const pickOption = (optionId: string) => {
    if (optionId === 'radar') {
      if (!radarCreated) {
        onAddRadar();
        setRadarCreated(true);
      }
      setActivePage('radar');
      setView('pages');
      setSheetOpen(false);
      say('建好了：机会雷达已放进「我的页面」。以后公司发新品、行业出新规，我会先把名单和开场白备好。');
    } else {
      say('好，那这次先不建。需要的时候说一声。');
    }
  };

  const openItem = (id: string) => setDrawerId(id);

  return (
    <>
      <div className="scr on" id="scr-desk">
        <aside className="rail">
          <div>
            <div className="rnav">
              <div
                className={view === 'pages' ? 'on' : ''}
                onClick={() => { setView('pages'); setActivePage('lead'); }}
              >
                我的工作台
              </div>
              <div className={view === 'turn' ? 'on' : ''} onClick={() => setView('turn')}>
                轮到我 <span className="cnt you num">{counts.you}</span>
              </div>
              <div onClick={() => showToast('按「助手在办」筛选将在接入 SDK 后提供')}>
                助手在办 <span className="cnt agent num">{counts.agent}</span>
              </div>
              <div onClick={() => showToast('按「等对方」筛选将在接入 SDK 后提供')}>
                等对方 <span className="cnt num">{counts.wait}</span>
              </div>
              <div onClick={() => setSheetOpen(true)}>和助手对话</div>
            </div>
          </div>

          <div>
            <h4>我的页面</h4>
            <div className="mini">
              {pages.map(item => (
                <div
                  key={item.id}
                  className={view === 'pages' && item.id === activePage ? 'on' : ''}
                  onClick={() => { setView('pages'); setActivePage(item.id); }}
                >
                  <span>{item.title}</span>
                  <span className="tag">{item.mine ? '矩阵 · 我加的' : item.tag}</span>
                </div>
              ))}
            </div>
          </div>

          <div>
            <h4>接入的系统</h4>
            <div className="mini">
              {[['企业邮箱', '已连通'], ['官网留言', '已连通'], ['企业微信', '已连通'], ['CRM', '已连通'], ['产品手册', '340 份']].map(([name, status]) => (
                <div key={name}><span>{name}</span><span className="st ok">{status}</span></div>
              ))}
            </div>
          </div>

          <div className="foot">由工坊发布：{blueprint.name} · 蓝图 v{blueprint.version}</div>
        </aside>

        <main className="dmain">
          <div className="greet">
            <h2>{view === 'turn' ? '轮到我' : `早上好，${name}`}</h2>
            <p>
              {view === 'turn'
                ? '需要你拍板、或者只有你能出面的事，助手按紧急程度排好了。'
                : '昨晚到现在，助手处理了 41 条新消息，推进了 26 件事。'}
            </p>
          </div>

          <div className="sum">
            <div><div className="k">助手已推进</div><div className="v agent num">{view === 'turn' ? 26 : 26}</div></div>
            <div><div className="k">轮到你</div><div className="v you num">{counts.you}</div></div>
            <div><div className="k">{view === 'turn' ? '等对方回复' : '等对方回复'}</div><div className="v num">{counts.wait}</div></div>
            <div className="note">
              {view === 'turn'
                ? '要授权 2 件 · 拿不准 1 件 · 要你出面 1 件'
                : '15:00 与恒信精密线上会，助手已备好方案和历史沟通摘要。'}
            </div>
          </div>

          {view === 'turn' ? (
            <TurnView
              blueprint={blueprint}
              approvals={approvals}
              onOpen={openItem}
              onDone={id => { onApprove(id); showToast('已确认，助手继续推进'); }}
              onToast={showToast}
            />
          ) : (
            <div className="boards">
              <PageView page={page} items={items} blueprint={blueprint} onOpen={openItem} />
            </div>
          )}

          {sheetOpen ? (
            <div className="sheet on" aria-label="和助手对话">
              <div className="sh-hd">
                <b>和助手的对话</b>
                <span>同事转来的事、助手的提醒、你交代的事，都在这里</span>
                <button onClick={() => setSheetOpen(false)}>收起 ⌄</button>
              </div>
              <div className="sh-body">
                {messages.length === 0 ? (
                  <div className="cv ai">
                    <span className="av" />
                    <div className="bd">
                      <div className="who">助手</div>
                      今天有 2 件需要你拍板的事，已经在「轮到我」里；其余 26 件我继续推进，有结果再告诉你。
                    </div>
                  </div>
                ) : null}
                {messages.map(message => (
                  <ChatBubble key={message.id} message={message} selfName={name} onPick={pickOption} />
                ))}
              </div>
            </div>
          ) : null}

          <div className={`dock${pinged ? ' ping' : ''}`}>
            <span className="ai-dot" />
            <input
              value={input}
              placeholder="交给助手一件事，或问我任何事"
              onChange={event => setInput(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') send(); }}
            />
            <button className="btn pri sm" onClick={send}>发送</button>
          </div>

          <Drawer item={drawerItem} blueprint={blueprint} onClose={() => setDrawerId(null)} onApprove={id => { onApprove(id); setDrawerId(null); showToast('已确认，助手继续推进'); }} onExternalConfirm={(chainId, nodeId) => { if (drawerItem) onExternalConfirm(drawerItem.id, chainId, nodeId); showToast('外部确认已记录，助手继续推进'); }} />
        </main>
      </div>
      {toast ? <div className="toast">{toast}</div> : null}
    </>
  );
}

function ChatBubble({ message, selfName, onPick }: { message: ChatMessage; selfName: string; onPick: (id: string) => void }) {
  if (message.extra === 'rule') {
    return (
      <div className="cv ai">
        <span className="av" />
        <div className="bd">
          <div className="who">助手</div>
          <div className="rule">
            <b>什么时候</b><span>公司发布新品，或出现与你客户行业相关的<b className="k">新规、新闻</b></span>
            <b>看谁</b><span>你负责的 <b className="k">41 家客户</b>，按产线和现有设备匹配</span>
            <b>交给你</b><span>匹配名单、理由和开场白草稿；<b className="k">你确认后再发出</b></span>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={`cv ${message.role}`}>
      <span className="av" style={message.role === 'me' ? { background: '#B5651D' } : undefined}>{message.role === 'me' ? selfName.slice(0, 1) : ''}</span>
      <div className="bd">
        <div className="who">{message.role === 'me' ? selfName : '助手'}</div>
        {message.text}
        {message.options?.length ? (
          <div className="acts">
            {message.options.map(option => (
              <button className="btn agent sm" key={option.id} onClick={() => onPick(option.id)}>{option.label}</button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function TurnView({ blueprint, approvals, onOpen, onDone, onToast }: {
  blueprint: Blueprint;
  approvals: WorkItem[];
  onOpen: (id: string) => void;
  onDone: (id: string) => void;
  onToast: (text: string) => void;
}) {
  return (
    <>
      <div className="grp">
        <h3>助手发现的机会</h3>
        <p>公司和行业有了新变化，助手先替你过了一遍客户名单。</p>
        <div className="turn opp">
          <div className="hd">
            <span className="tag new">新品机会</span>
            <div className="t">HX-5 今天上线：你负责的 41 家客户里，7 家的产线最匹配</div>
          </div>
          <div className="opp-list">
            <div><b>常州天择新能源</b>三季度新增两条极片产线，在用设备已 5 年</div>
            <div><b>华锐电子</b>HX-3 已满负荷，二期扩容在谈</div>
            <div><b>嘉兴明川</b>上月反馈误检率偏高，HX-5 可降到 0.3%</div>
          </div>
          <div className="ft">
            另有 4 家 · 每家都备好了开场白草稿
            <div className="acts">
              <button className="btn sm" onClick={() => onToast('逐个查看将在接入真实数据后提供')}>逐个看看</button>
              <button className="btn you sm" onClick={() => onToast('7 封开场白已放进待确认，助手会逐个跟进')}>全部交给助手发出</button>
            </div>
          </div>
        </div>
        <div className="turn opp">
          <div className="hd">
            <span className="tag new">行业动态</span>
            <div className="t">动力电池新国标明年 7 月实施，新增极片缺陷检测要求</div>
          </div>
          <div className="opp-list">
            <div><b>苏州锐能电池</b>现有产线没有极片缺陷检测</div>
            <div><b>湖州储能科技</b>明年 7 月前要完成产线改造</div>
            <div><b>常州天择新能源</b>新产线验收需满足新标</div>
          </div>
          <div className="ft">
            来源：工信部公告 10-24、你的 CRM · 共 4 家
            <div className="acts"><button className="btn sm" onClick={() => onToast('话术草稿已备好')}>看看怎么聊</button></div>
          </div>
        </div>
      </div>

      <div className="grp">
        <h3>要授权</h3>
        <p>规则要求你本人确认。</p>
        {approvals.map(item => {
          const baton = deriveBaton(item, blueprint);
          const rule = baton.side === 'us' && baton.kind === 'human' ? ruleOf(blueprint, baton.ruleId) : undefined;
          return (
          <div className="turn" key={item.id}>
            <div>
              <div className="t">{rule?.ask ?? item.title}</div>
              <div className="d">{item.title} · {rule?.why ?? '规则要求你本人确认'}</div>
            </div>
            <div className="acts">
              <button className="btn you sm" onClick={() => onDone(item.id)}>确认并发送</button>
              <button className="btn sm" onClick={() => onOpen(item.id)}>看详情</button>
            </div>
          </div>
          );
        })}
        {approvals.length === 0 ? <div className="turn"><div className="d">暂时没有需要你授权的动作。</div></div> : null}
      </div>
    </>
  );
}

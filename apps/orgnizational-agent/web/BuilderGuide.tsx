import { useState } from 'react';

export function BuilderGuide({ pending, error, onSubmit }: { pending: boolean; error: string; onSubmit: (topic: string) => void }) {
  const [topic, setTopic] = useState('');
  const [focused, setFocused] = useState(false);
  const examples = [
    '帮财务做一个报账审核工作台：先收单，再按部门聚合，审计确认后生成凭证并归档。',
    '做一个客户续约工作台：助手跟进到期时间，销售确认报价，客户回复后进入合同。',
    '做一个招聘面试工作台：简历筛选、用人经理确认、安排面试、反馈归档。',
  ];
  return (
    <div className="spane on">
      <div className="page">
        <div className="builder-guide">
          <span className="tag">对话搭建</span>
          <h2>先说说你想让这个岗位做什么</h2>
          <p>用一段业务话描述要处理的事、谁参与、卡在哪一步。助手会先研究可用的技能、连接器和知识库，再把它搭成工作台。</p>
          <textarea
            className={`builder-guide-input${focused ? ' on' : ''}`}
            autoFocus
            value={topic}
            onChange={event => setTopic(event.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder="例如：帮财务做一个报账审核工作台，先收单，再按部门聚合，审计确认后生成凭证并归档。"
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && topic.trim() && !pending) onSubmit(topic.trim());
            }}
          />
          <div className="builder-guide-examples">
            <span>试试：</span>
            {examples.map(example => <button key={example} type="button" onClick={() => setTopic(example)}>{example.slice(0, 18)}…</button>)}
          </div>
          {error ? <div className="login-error">{error}</div> : null}
          <div className="builder-guide-actions">
            <span>⌘ + Enter 发送</span>
            <button className="btn pri" disabled={!topic.trim() || pending} onClick={() => onSubmit(topic.trim())}>{pending ? '正在创建工作台…' : '开始搭建'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

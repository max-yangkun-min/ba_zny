import { useId } from 'react';
import type { Baton as BatonValue } from '../shared/blueprint';
import { batonLabel, batonTone } from '../shared/blueprint';

export function AiMark({ size = 28 }: { size?: number }) {
  const id = `orga-mark-${useId().replace(/:/g, '')}`;
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" fill="none" aria-hidden style={{ display: 'block', flex: 'none' }}>
      <defs>
        <linearGradient id={id} x1="5" y1="3" x2="36" y2="38" gradientUnits="userSpaceOnUse">
          <stop stopColor="#2F6BFF" />
          <stop offset="0.55" stopColor="#1677E8" />
          <stop offset="1" stopColor="#12B8A6" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="38" height="38" rx="11" fill={`url(#${id})`} />
      <path d="M20 13v12M20 25l-8 5M20 25l8 5" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" opacity=".95" />
      <circle cx="20" cy="10.5" r="3.6" fill="#fff" />
      <circle cx="11" cy="31" r="3.2" fill="#fff" fillOpacity=".94" />
      <circle cx="29" cy="31" r="3.2" fill="#fff" fillOpacity=".94" />
      <circle cx="20" cy="10.5" r="1.25" fill="#2F6BFF" />
    </svg>
  );
}

export function Avatar({ name, color, size = 34 }: { name: string; color: string; size?: number }) {
  return (
    <span className="av" style={{ width: size, height: size, background: color, fontSize: Math.round(size * 0.44) }}>
      {name.slice(0, 1)}
    </span>
  );
}

export const STATIC_BATONS: Record<'agent' | 'you' | 'wait', BatonValue> = {
  agent: { side: 'us', kind: 'agent' },
  you: { side: 'us', kind: 'human', ruleId: '', ask: '' },
  wait: { side: 'them', kind: 'reply' },
};

export function Baton({ baton, run = false }: { baton: BatonValue; run?: boolean }) {
  return <span className={`baton ${batonTone(baton)}${run ? ' run' : ''}`}>{batonLabel(baton)}</span>;
}

export function Prob({ value }: { value: number }) {
  return (
    <span className="prob">
      <i>成单概率</i>
      <b className="num">{value}%</b>
    </span>
  );
}

export function Spark({ values, color, width = 130, height = 30 }: { values: number[]; color: string; width?: number; height?: number }) {
  const max = Math.max(...values);
  const min = Math.min(...values);
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * width;
      const y = height - 3 - ((value - min) / (max - min || 1)) * (height - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden>
      <polyline points={points} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
    </svg>
  );
}

export function SectionHeader(props: { title: string; tags?: string[]; source?: string; mine?: boolean }) {
  return (
    <div className="bhd">
      <h3>{props.title}</h3>
      {props.tags?.map(tag => <span className="tag" key={tag}>{tag}</span>)}
      {props.mine ? <span className="tag mine">我的个人页面</span> : null}
      {props.source ? <span className="src">{props.source}</span> : null}
    </div>
  );
}

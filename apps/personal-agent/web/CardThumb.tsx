import type { CardType } from '../shared/cards';

/** The market hands the shipped definition, which is all the sketch needs. */
export type ThumbSource = Pick<CardType, 'definition'>;

/**
 * A line sketch of the layout, not a miniature copy of the card. Real text at
 * 44px would be unreadable and would make the list noisy.
 */
export function CardThumb({ card }: { card: ThumbSource }) {
  const layout = card.definition.layout;
  return <span className={`card-thumb layout-${layout}`} aria-hidden="true">
    {layout === 'decision' && <>
      <span className="thumb-row"><i className="thumb-dot" /><i className="thumb-line" /></span>
      <span className="thumb-row"><i className="thumb-dot" /><i className="thumb-line short" /></span>
    </>}
    {layout === 'steps' && <>
      <span className="thumb-row"><i className="thumb-check" /><i className="thumb-line" /></span>
      <span className="thumb-row"><i className="thumb-check running" /><i className="thumb-line short" /></span>
      <span className="thumb-row"><i className="thumb-check" /><i className="thumb-line" /></span>
    </>}
    {layout === 'table' && <>
      <span className="thumb-grid head"><i /><i /><i /></span>
      <span className="thumb-grid"><i /><i /><i /></span>
      <span className="thumb-grid"><i /><i /><i /></span>
    </>}
    {layout === 'metrics' && <>
      <span className="thumb-metric"><i className="thumb-big" /></span>
      <span className="thumb-bar"><i /><i /><i /></span>
    </>}
    {layout === 'timeline' && <>
      <span className="thumb-row"><i className="thumb-time" /><i className="thumb-line" /></span>
      <span className="thumb-row"><i className="thumb-time" /><i className="thumb-line short" /></span>
      <span className="thumb-row"><i className="thumb-time" /><i className="thumb-line" /></span>
    </>}
    {layout === 'brief' && <>
      <span className="thumb-line" />
      <span className="thumb-picture" />
    </>}
    {layout === 'collect' && <>
      <span className="thumb-field" /><span className="thumb-field" /><span className="thumb-field short" />
    </>}
  </span>;
}

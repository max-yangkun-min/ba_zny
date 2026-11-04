import type { PageSpec } from '../shared/blueprint';

export type { WorkItem, Baton, BatonTone, Blueprint, PageSpec, ChainState, NodeStatus } from '../shared/blueprint';
export type PageDef = PageSpec;

export interface ChatMessage {
  id: string;
  role: 'ai' | 'me';
  text: string;
  options?: { id: string; label: string; picked?: boolean }[];
  extra?: 'radar' | 'rule';
}

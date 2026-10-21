export type Scope = { mode: 'all' | 'industry'; industries: string[] };
export type StrategyPackage = {
  name: string; description: string; principles: string; conditions: string;
  requirements: string[]; time: string; files: {path: string; content: string}[];
};
export type StrategyVersion = {id: string; strategy_id: string; number: number; hash: string; package: StrategyPackage; created: string; validated: boolean};
export type Strategy = {id: string; owner: string | null; source: 'builtin' | 'private'; name: string; latest: StrategyVersion; created: string};
export type Assumptions = {entry: 'open' | 'close'; holdDays: number; position: number; cost: number; benchmark: string; adjustment: 'point-in-time' | 'none'};
export const DEFAULT_ASSUMPTIONS: Assumptions = {entry:'open',holdDays:5,position:10,cost:0.2,benchmark:'000300.SH',adjustment:'point-in-time'};
export type JobKind = 'recommend' | 'generate' | 'validate' | 'backtest' | 'review' | 'review_analysis' | 'probe';
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
export type Job = {id: string; owner: string; kind: JobKind; status: JobStatus; input: any; result: any; error: string | null; ba_id: string | null; model: string | null; created: string; updated: string; started: string | null; epoch: string; notified: boolean};
export type RunEvent = {sequence: number; job_id: string; stage: string; message: string; created: string};
export type Recommendation = {summary: string; picks: {code: string; name: string; action: 'observe' | 'buy' | 'avoid'; reasons: string[]; risks: string[]; evidence: Record<string,unknown>}[]; limitations: string[]; market_time: string; source: string; assumptions: Assumptions};
export type Subscription = {id: string; owner: string; version_id: string; time: string; enabled: boolean; scope: Scope; assumptions: Assumptions; model: string; created: string};
export const DATA_CAPABILITIES = ['quote','quotes','daily','calendar','industry_members','sector_tree','corporate_actions'] as const;

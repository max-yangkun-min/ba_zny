import type { ModelCatalog, ModelOption, SendOptions } from '@blade-hq/agent-client';
import { BladeApiError } from '@blade-hq/agent-client';
import type { ModelSettings } from '../shared/types.js';
import type { BladeRuntime } from './blade.js';
import type { Store } from './store.js';

export const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const DEFAULT_MODEL = 'deepseek-4.1-flash';

/**
 * A refused credential, as opposed to a request that simply did not get through.
 *
 * Only these retire an account from the shared catalog: the server answered and
 * said the token is not valid, so no retry will change that. A timeout or a 5xx
 * says nothing about the account and must not shrink the intersection.
 */
function isCredentialsRejected(error: unknown) {
  return error instanceof BladeApiError && (error.status === 401 || error.status === 403);
}

export function availableModels(catalog: ModelCatalog) {
  return catalog.models.filter(model => !catalog.unavailableModelIds?.includes(model.id));
}

function settingsFor(model: ModelOption, reasoningLevel: string | null): ModelSettings {
  if (reasoningLevel !== null && (!model.thinkingAvailable || !model.reasoningLevels?.includes(reasoningLevel) || !REASONING_LEVELS.includes(reasoningLevel as typeof REASONING_LEVELS[number]))) throw new Error('该模型不支持所选思考强度');
  if (reasoningLevel === null && model.reasoningLevels?.length) throw new Error('请选择思考强度');
  return { model: model.id, reasoningLevel: reasoningLevel as ModelSettings['reasoningLevel'], thinking: !!model.thinkingAvailable && reasoningLevel !== 'off' };
}

export class ModelSettingsService {
  constructor(private store: Store, private blade: BladeRuntime) {}
  async catalog(owner: string): Promise<ModelCatalog> {
    const owners = [...new Set([owner, ...this.store.all<{ id: string }>('SELECT id FROM users').map(user => user.id)])];
    // A shared setting must work for every account, so the catalog is the
    // intersection across all of them. An account whose credentials were
    // rejected is left out rather than failing the whole read: it cannot be
    // used again, and one dead account must not make the setting unreachable
    // for everyone else.
    //
    // Any other failure (timeout, 5xx) keeps that account in the intersection by
    // failing the read. Dropping it would narrow the catalog to models the
    // unreported account may not support, and the administrator would be
    // allowed to save a setting that breaks it once it recovers -- `sendOptions`
    // hands the shared value to every owner without re-checking it.
    const results = await Promise.all(owners.filter(id => this.store.token(id)).map(async id => {
      try { return { id, catalog: await this.blade.client(id).models.list({ signal: AbortSignal.timeout(10000) }) }; }
      catch (error) {
        if (id === owner || !isCredentialsRejected(error)) throw error;
        return { id, error };
      }
    }));
    const catalogs = results.flatMap(result => result.catalog ? [result.catalog] : []);
    if (!catalogs.length) return { default: '', models: [] };
    const models = availableModels(catalogs[0]).flatMap(model => {
      const matches = catalogs.map(catalog => availableModels(catalog).find(option => option.id === model.id));
      if (matches.some(option => !option)) return [];
      const thinkingAvailable = matches.every(option => option!.thinkingAvailable);
      const reasoningLevels = (model.reasoningLevels ?? []).filter(level => matches.every(option => option!.reasoningLevels?.includes(level)));
      if (matches.some(option => option!.reasoningLevels?.length) && !reasoningLevels.length) return [];
      return [{ ...model, thinkingAvailable, reasoningLevels,
        defaultReasoningLevel: reasoningLevels.includes(model.defaultReasoningLevel ?? '') ? model.defaultReasoningLevel : reasoningLevels.find(level => level !== 'off') }];
    });
    return { default: models.some(model => model.id === catalogs[0].default) ? catalogs[0].default : '', models };
  }
  async initialize(owner: string, catalog?: ModelCatalog): Promise<ModelSettings | null> {
    const saved = this.store.modelSettings();
    if (saved) return saved;
    catalog ??= await this.catalog(owner);
    const models = availableModels(catalog);
    const matches = models.filter(model => model.id.split('::').at(-1)?.split('/').at(-1) === DEFAULT_MODEL);
    // Keep the catalog's default provider when several providers offer Flash.
    const model = models.find(model => model.id === DEFAULT_MODEL)
      ?? matches.find(model => model.id === catalog.default)
      ?? (matches.length === 1 ? matches[0] : undefined)
      ?? models.find(model => model.id === catalog.default);
    if (!model) return this.store.modelSettings();
    const level = model.defaultReasoningLevel || model.reasoningLevels?.find(level => level !== 'off') || null;
    this.store.saveModelSettings(settingsFor(model, level), true);
    return this.store.modelSettings();
  }
  async save(owner: string, modelId: string, reasoningLevel: string | null) {
    const model = availableModels(await this.catalog(owner)).find(model => model.id === modelId);
    if (!model) throw new Error('所选模型当前不可用');
    const settings = settingsFor(model, reasoningLevel);
    this.store.saveModelSettings(settings);
    this.store.refreshPendingPreparedModels(owner, settings);
    return settings;
  }
  async sendOptions(owner: string): Promise<SendOptions> {
    const settings = await this.initialize(owner);
    if (!settings) throw new Error('请管理员先配置助手模型');
    return { model: settings.model, thinkingOverride: settings.thinking,
      ...(settings.reasoningLevel ? { reasoningLevel: settings.reasoningLevel } : {}) };
  }
}

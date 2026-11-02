import { z } from 'zod';

// Project display metadata only. SW 保存托管凭据；BA 保存本地启用意图。
export const connectorCatalog = z.object({
  connectors: z.array(z.object({
    name: z.string(),
    display_name: z.string(),
    icon: z.string().nullish(),
    available: z.boolean().default(true),
    description: z.string().default(''),
    source: z.string(),
    operations: z.number().int().nonnegative(),
    connection: z.object({
      status: z.string(),
      account_label: z.string().default(''),
      verified_at: z.string().default(''),
    }),
  })),
});

export type Connector = z.infer<typeof connectorCatalog>['connectors'][number];

export const connectorName = z.string().max(200).regex(/^connector\.(?:personal|builtin)\.[a-zA-Z0-9_.-]+$/);
export const connectionPath = (name: string) => `/api/connectors/${encodeURIComponent(name)}/connection`;
const configState = z.object({
  state: z.string(),
  schema: z.record(z.string(), z.unknown()).nullable(),
  values: z.record(z.string(), z.unknown()),
  write_only: z.array(z.string()),
  revision: z.string().nullable(),
});
const connectionView = z.object({
  name: z.string(),
  config: configState,
  connection: connectorCatalog.shape.connectors.element.shape.connection,
  authorization: z.object({ type: z.enum(['browser', 'device', 'managed']) }).nullable().optional(),
});

export function projectConnection(response: unknown) {
  const view = connectionView.parse(response);
  // BA redacts secrets. Also remove every marked value at the PA boundary.
  for (const pointer of view.config.write_only) {
    const parts = pointer.slice(1).split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    let object: unknown = view.config.values;
    for (const part of parts.slice(0, -1)) object = object && typeof object === 'object' && Object.hasOwn(object, part) ? (object as Record<string, unknown>)[part] : undefined;
    if (object && typeof object === 'object') delete (object as Record<string, unknown>)[parts.at(-1)!];
  }
  const props = view.config.schema?.properties;
  if (props && typeof props === 'object') for (const [key, property] of Object.entries(props)) {
    if (property && typeof property === 'object' && 'writeOnly' in property && property.writeOnly === true) delete view.config.values[key];
  }
  return { name: view.name, config: view.config, connection: view.connection,
    browserAuthorization: view.authorization?.type === 'browser',
    deviceAuthorization: view.authorization?.type === 'device',
    managedAuthorization: view.authorization?.type === 'managed',
  };
}

export const connectorUpdate = z.object({
  name: connectorName,
  authorizationId: z.uuid().optional(),
  expected_revision: z.string().max(50).nullable(),
  set: z.array(z.object({ path: z.string().min(1).max(1000).startsWith('/'), value: z.json() })).max(100),
  remove: z.array(z.string().min(1).max(1000).startsWith('/')).max(100).default([]),
});

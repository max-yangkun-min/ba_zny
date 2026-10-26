export type Property = { type?: string | string[]; title?: string; description?: string; writeOnly?: boolean; enum?: unknown[]; default?: unknown; const?: unknown; properties?: unknown; items?: unknown; [key: string]: unknown };
export const fieldType = (field: Property) => Array.isArray(field.type) ? field.type.find(t => t !== 'null') : field.type;

export function connectorForm(schema: Record<string, unknown>) {
  const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties as Record<string, Property> : {};
  const fields = Object.entries(properties);
  // These alternatives add only presence requirements to the shared fields.
  // Branch-specific fields, constraints and secret annotations need a different renderer.
  const alternatives = Array.isArray(schema.anyOf) && schema.anyOf.length > 0 && schema.anyOf.every(branch =>
    branch && typeof branch === 'object' && !Array.isArray(branch) && Object.keys(branch).every(key => key === 'required') &&
    Array.isArray(branch.required) && branch.required.length > 0 && branch.required.every((key: unknown) => typeof key === 'string' && Object.hasOwn(properties, key)))
    ? schema.anyOf.map(branch => branch.required as string[]) : null;
  const unsupported = ('anyOf' in schema && !alternatives) || ['oneOf', 'allOf', '$ref', 'if', 'dependentSchemas', 'patternProperties'].some(k => k in schema) || fields.some(([, f]) => !f || typeof f !== 'object' || ['oneOf', 'anyOf', 'allOf', '$ref', 'if'].some(k => k in f) || (f.const === undefined && !['string', 'number', 'integer', 'boolean', 'object', 'array'].includes(fieldType(f) ?? '')) || (f.writeOnly && fieldType(f) !== 'string'));
  return { fields, alternatives, unsupported, required: Array.isArray(schema.required) ? schema.required as string[] : [] };
}

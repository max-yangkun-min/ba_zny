import original from "../../../../../../builtin/packs/original/pack.json"

export const copyDefinitions = original.strings
export type CopyKey = keyof typeof copyDefinitions

export function resolveCopy(key: CopyKey, value: string | undefined, productName: string): string {
  return (value ?? copyDefinitions[key].text).replace(/\{(?:product_name|产品名称)\}/g, () => productName)
}

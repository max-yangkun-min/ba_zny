declare module "yaml" {
  const YAML: {
    parse(input: string): unknown
    stringify(value: unknown): string
  }

  export default YAML
}

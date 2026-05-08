/** @jvmr/pptx-to-html 未提供 TypeScript 声明时的占位类型 */
declare module "@jvmr/pptx-to-html" {
  export function pptxToHtml(buffer: ArrayBuffer): Promise<string[]>
}

// docx-preview 0.3.7 reads explicit w:eastAsia but drops w:eastAsiaTheme.
// Its keepOrigin option retains the XML of each resolved OPC part. Reparse only
// changed parts in the preview model, without unpacking or rewriting the file.
interface DocxPart {
  _xmlDocument?: Document
  parseXml(root: Element): void
}

interface ThemeDocument {
  parts: DocxPart[]
  themePart?: DocxPart
  settingsPart?: DocxPart
}

const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main"

function eastAsianScript(language = "") {
  if (/^ja\b/i.test(language)) return "Jpan"
  if (/^ko\b/i.test(language)) return "Hang"
  if (/^zh-.*\b(?:Hant|HK|MO|TW)\b/i.test(language)) return "Hant"
  if (!language || /^zh\b/i.test(language)) return "Hans"
  return undefined
}

function themeTypeface(group: Element | undefined, script: string | undefined) {
  if (!group) return
  const ea = group.getElementsByTagNameNS(drawing, "ea")[0]?.getAttribute("typeface")
  const name = ea || Array.from(group.getElementsByTagNameNS(drawing, "font"))
    .find(font => font.getAttribute("script") === script)?.getAttribute("typeface")
  if (!name) return
  // The renderer emits the attribute into CSS. Keep the document's typeface
  // a single quoted CSS string even when it contains punctuation.
  return `"${name.replace(/["\\\r\n\f]/g, c => `\\${c.charCodeAt(0).toString(16)} `)}"`
}

export function applyEastAsianThemeFonts(document: ThemeDocument) {
  const scheme = document.themePart?._xmlDocument?.getElementsByTagNameNS(drawing, "fontScheme")[0]
  const language = document.settingsPart?._xmlDocument?.getElementsByTagNameNS(word, "themeFontLang")[0]
  const script = eastAsianScript(language?.getAttributeNS(word, "eastAsia") ?? "")
  const faces = new Map([
    ["majorEastAsia", themeTypeface(scheme?.getElementsByTagNameNS(drawing, "majorFont")[0], script)],
    ["minorEastAsia", themeTypeface(scheme?.getElementsByTagNameNS(drawing, "minorFont")[0], script)],
  ])

  for (const part of document.parts) {
    const xml = part._xmlDocument
    if (!xml) continue
    part._xmlDocument = undefined
    let changed = false
    for (const fonts of xml.getElementsByTagNameNS(word, "rFonts")) {
      const face = faces.get(fonts.getAttributeNS(word, "eastAsiaTheme") ?? "")
      if (!face) continue
      fonts.setAttributeNS(word, "w:eastAsia", face)
      // Both Latin theme slots use a:latin. Only HAnsi has a CSS variable in
      // docx-preview; an undefined var() invalidates the whole fallback list.
      const ascii = fonts.getAttributeNS(word, "asciiTheme")
      if (ascii === "minorAscii" || ascii === "majorAscii") {
        fonts.setAttributeNS(word, "w:asciiTheme", ascii.replace("Ascii", "HAnsi"))
      }
      changed = true
    }
    if (changed) part.parseXml(xml.documentElement)
  }
}

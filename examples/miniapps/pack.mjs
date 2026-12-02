import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const examples = ["skill-ranking", "my-session-stats", "session-summary", "ai-drawing-wall", "minimal-search"]
const [selection = "all", destination = "."] = process.argv.slice(2)
if (selection !== "all" && !examples.includes(selection)) {
  throw new Error(`请选择 all 或 ${examples.join("、")}`)
}
const read = (path) => readFile(new URL(path, import.meta.url), "utf8")
const [bridge, css] = await Promise.all([read("./bridge.js"), read("./common.css")])
await mkdir(destination, { recursive: true })
for (const name of selection === "all" ? examples : [selection]) {
  const manifest = JSON.parse(await read(`./${name}/pack.json`))
  const entry = manifest.components[0].entry
  const page = (await read(`./${name}/${entry}`))
    .replace("<!-- pack:styles -->", () => `<style>${css}</style>`)
    .replace("<!-- pack:bridge -->", () => `<script>${bridge}
      pack.on("blade:pack:theme", ({ theme }) => { document.documentElement.dataset.theme = theme })</script>`)
  const files = { "pack.json": JSON.stringify(manifest, null, 2), [entry]: page }
  if (manifest.persona) files[manifest.persona] = await read(`./${name}/${manifest.persona}`)
  const target = resolve(destination, `${name}.zip`)
  await writeFile(target, zip(files))
  console.log(target)
}

// ZIP store format; no build tool or third-party dependency is needed.
function zip(files) {
  const chunks = [], directory = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name), data = Buffer.from(text)
    let crc = 0xffffffff
    for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0) }
    crc = (crc ^ 0xffffffff) >>> 0
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6)
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42)
    chunks.push(header, filename, data); directory.push(central, filename)
    offset += header.length + filename.length + data.length
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(directory.length / 2, 8); end.writeUInt16LE(directory.length / 2, 10)
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, central, end])
}

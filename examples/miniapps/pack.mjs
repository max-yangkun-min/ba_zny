import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const examples = ["skill-ranking", "my-session-stats", "session-summary", "ai-drawing-wall"]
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
  const files = { [entry]: page }
  if (manifest.persona) files[manifest.persona] = await read(`./${name}/${manifest.persona}`)
  const target = resolve(destination, `${name}.json`)
  await writeFile(target, JSON.stringify({ manifest, files }, null, 2) + "\n", "utf8")
  console.log(target)
}

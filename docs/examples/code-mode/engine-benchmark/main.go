// This isolated benchmark is not linked into BA or used to execute user code.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/dop251/goja"
)

const computation = `async function compute() {
  const data = await hostTool();
  let count = 0, total = 0;
  for (const row of data.bars) if (row.close >= 99) {count++; total += row.close;}
  return {analyzed:data.bars.length,selected:count,total};
} compute();`

func milliseconds(start time.Time) float64 { return float64(time.Since(start).Nanoseconds()) / 1e6 }

func main() {
	node := flag.String("node", "node", "Node executable")
	compiler := flag.String("compiler", "../../../../ba/internal/runner/codemode/runtime/node_modules/typescript/lib/typescript.js", "TypeScript compiler path")
	flag.Parse()
	bars := make([]map[string]any, 10000)
	for i := range bars {
		bars[i] = map[string]any{"code": fmt.Sprintf("%06d.SH", i), "close": i % 100}
	}
	payload, err := json.Marshal(map[string]any{"bars": bars})
	check(err)
	start := time.Now()
	vm := goja.New()
	startup := milliseconds(start)
	start = time.Now()
	check(vm.Set("raw", string(payload)))
	_, err = vm.RunString(`globalThis.hostTool = () => Promise.resolve(JSON.parse(raw));`)
	check(err)
	setup := milliseconds(start)
	var result any
	samples := []float64{}
	for i := 0; i < 5; i++ {
		start = time.Now()
		value, err := vm.RunString(computation)
		check(err)
		promise, ok := value.Export().(*goja.Promise)
		if !ok || promise.State() != goja.PromiseStateFulfilled {
			panic("Goja Promise did not complete")
		}
		result = promise.Result().Export()
		samples = append(samples, milliseconds(start))
	}
	file, err := os.CreateTemp("", "code-mode-engine-*.json")
	check(err)
	defer os.Remove(file.Name())
	fixture, err := json.Marshal(map[string]any{"raw": string(payload), "program": computation})
	check(err)
	_, err = file.Write(fixture)
	check(err)
	check(file.Close())
	absoluteCompiler, err := filepath.Abs(*compiler)
	check(err)
	start = time.Now()
	output, err := exec.Command(*node, "node-benchmark.mjs", file.Name(), absoluteCompiler).Output()
	check(err)
	nodeWall := milliseconds(start)
	var nodeResult map[string]any
	check(json.Unmarshal(output, &nodeResult))
	report := map[string]any{"rows": len(bars), "json_bytes": len(payload), "goja": map[string]any{"startup_ms": startup, "setup_ms": setup, "parse_bridge_compute_ms": samples, "result": result}, "node": nodeResult, "node_process_wall_ms": nodeWall, "scope": "in-process JSON/Promise bridge comparison; no sandbox, RPC, Python or network; strict compiler cost only on Node"}
	encoded, err := json.MarshalIndent(report, "", "  ")
	check(err)
	fmt.Println(string(encoded))
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

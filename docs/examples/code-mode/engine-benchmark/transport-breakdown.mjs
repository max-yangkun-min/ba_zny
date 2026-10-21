// Isolated measurements, never loaded by the product runtime.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
}
const samples = Number(option('--samples', '30'));
const warmup = Number(option('--warmup', '5'));
assert(Number.isInteger(samples) && samples >= 5 && samples <= 1000);
assert(Number.isInteger(warmup) && warmup >= 0 && warmup <= 100);
const folder = mkdtempSync(join(option('--temp-dir', tmpdir()), 'code-mode-transport-'));
const measurements = {};
function measure(name, action, verify) {
  for (let i = 0; i < warmup; i++) verify(action());
  const times = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    const result = action();
    times.push(performance.now() - start);
    verify(result); // Assertions and statistics are outside the measured region.
  }
  const sorted = [...times].sort((a, b) => a - b);
  measurements[name] = {
    samples_ms: times,
    median_ms: (sorted[Math.floor((samples - 1) / 2)] + sorted[Math.floor(samples / 2)]) / 2,
    p95_ms: sorted[Math.ceil(samples * 0.95) - 1],
  };
}
try {
  const bars = Array.from({length: 10000}, (_, i) => ({code: `${String(i).padStart(6, '0')}.SH`, close: i % 100}));
  const payload = {bars};
  const json = JSON.stringify(payload);
  const bytes = Buffer.from(json);
  const jsonl = bars.map(row => JSON.stringify(row)).join('\n') + '\n';
  const jsonlBytes = Buffer.from(jsonl);
  const fixture = join(folder, 'fixture.json');
  const file = join(folder, 'buffered.bin');
  const durable = join(folder, 'durable.bin');
  writeFileSync(fixture, bytes);
  writeFileSync(file, bytes);
  const expected = {selected: bars.filter(row => row.close >= 99).map(row => row.code).sort(), analyzed: bars.length};
  const resultJson = JSON.stringify(expected);
  measure('json_stringify', () => JSON.stringify(payload), value => assert.equal(value, json));
  measure('utf8_encode', () => Buffer.from(json), value => assert(value.equals(bytes)));
  measure('utf8_decode', () => bytes.toString('utf8'), value => assert.equal(value, json));
  measure('json_parse', () => JSON.parse(json), value => assert.deepEqual(value, payload));
  measure('jsonl_stringify', () => bars.map(row => JSON.stringify(row)).join('\n') + '\n', value => assert.equal(value, jsonl));
  measure('jsonl_parse', () => jsonl.trimEnd().split('\n').map(line => JSON.parse(line)), value => assert.deepEqual(value, bars));
  measure('compute', () => ({selected: [...new Set(bars.filter(row => row.close >= 99).map(row => row.code))].sort(), analyzed: bars.length}), value => assert.deepEqual(value, expected));
  measure('result_stringify', () => JSON.stringify(expected), value => assert.equal(value, resultJson));
  measure('file_write_buffered', () => writeFileSync(file, bytes), () => assert(readFileSync(file).equals(bytes)));
  measure('file_read_buffered', () => readFileSync(file), value => assert(value.equals(bytes)));
  measure('file_write_fsync', () => {
    const fd = openSync(durable, 'w');
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  }, () => assert(readFileSync(durable).equals(bytes)));
  // The actual example uses JSONL. Measure its byte I/O as well as its distinct parsing cost.
  measure('jsonl_file_write_buffered', () => writeFileSync(file, jsonlBytes), () => assert(readFileSync(file).equals(jsonlBytes)));
  measure('jsonl_file_read_buffered', () => readFileSync(file), value => assert(value.equals(jsonlBytes)));
  const python = spawnSync(option('--python', 'python3'), [fileURLToPath(new URL('./transport-breakdown.py', import.meta.url)), fixture, folder, String(samples), String(warmup)], {encoding: 'utf8', timeout: 120000, maxBuffer: 2 * 1024 * 1024});
  if (python.error) throw python.error;
  assert.equal(python.status, 0, python.stderr);
  const pythonReport = JSON.parse(python.stdout);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(pythonReport.input_sha256, sha256);
  assert.equal(pythonReport.jsonl_bytes, jsonlBytes.length);
  assert.deepEqual(pythonReport.result, expected);
  console.log(JSON.stringify({
    measured_at: new Date().toISOString(),
    methodology: {
      samples, warmup, rows: bars.length,
      fixture: 'controlled data: code=zero-padded index + .SH, close=index modulo 100, threshold=99',
      timer: 'monotonic wall time; assertions, setup, process startup and statistics excluded',
      file_io: 'synchronous, sequential, warmed OS page cache; buffered writes include open/truncate/write/close; fsync variant includes file fsync but not parent directory fsync',
      limitations: 'microbenchmark only; no RPC, MCP/Pydantic validation, sandbox startup, TS checking, model, network or cold-disk claims; JSON and JSONL are separate encodings; overlapping metrics must not be added as an end-to-end latency estimate',
    },
    input_sha256: sha256, json_bytes: bytes.length, jsonl_bytes: jsonlBytes.length,
    file_reference_bytes: Buffer.byteLength(JSON.stringify({path: '/tmp/market.jsonl', min_close: 99})),
    result: expected,
    node: {version: process.version, platform: process.platform, measurements},
    python: pythonReport,
    cleanup: 'temporary fixture and measurement files removed in finally before process exit',
  }, null, 2));
} finally {
  rmSync(folder, {recursive: true, force: true});
}

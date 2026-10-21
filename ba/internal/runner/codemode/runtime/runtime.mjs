// Go owns lifecycle and tools; this loader runs only inside the user sandbox.
import ts from 'typescript';
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Script, createContext } from 'node:vm';
import { Console } from 'node:console';

const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const lines = createInterface({ input: process.stdin });
let started = false;
let respond;
console = new Console(process.stderr, process.stderr);
lines.on('line', line => {
  try {
    if (!started) {
      started = true;
      run(JSON.parse(line)).catch(error => finish({ status: 'runtime_error', error: String(error?.stack || error) }));
    } else {
      if (!respond) throw new Error('Program has no pending tool bridge');
      respond(line);
    }
  } catch (error) {
    finish({ status: 'runtime_error', error: String(error) });
  }
});
lines.on('close', () => process.exit(0));
function finish(value) {
  send({ kind: 'done', ...value });
  lines.pause();
}

export function compile(code, declarations, cwd) {
  const file = path.resolve(cwd, '__blade_code_mode__.mts');
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const forbidden = [];
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) ||
        ts.isImportTypeNode(node) || node.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isExportDeclaration(node) || ts.isExportAssignment(node) ||
        node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      const loc = source.getLineAndCharacterOfPosition(node.getStart(source));
      forbidden.push({file, line:loc.line + 1, column:loc.character + 1,
        code:'BA_MODULE_NOT_SUPPORTED', message:'Code Mode does not support import or module exports, including with force. Discover a platform tool or bind a Skill MCP instead.'});
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (forbidden.length) return {diagnostics:forbidden, forbidden:true, syntax:[], javascript:''};
  const options = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, skipLibCheck: false, types: [], lib: ['lib.es2022.d.ts'], noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host), exists = host.fileExists.bind(host);
  const isEntry = name => path.resolve(name) === file;
  host.readFile = name => isEntry(name) ? code + '\n' + declarations + '\nexport {};\n' : read(name);
  host.fileExists = name => isEntry(name) || exists(name);
  const program = ts.createProgram([file], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => {
    const loc = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
    return {file:d.file?.fileName, line:loc ? loc.line + 1 : undefined,
      column:loc ? loc.character + 1 : undefined, code:d.code,
      message:ts.flattenDiagnosticMessageText(d.messageText, '\n')};
  });
  const emitted = ts.transpileModule(code, {compilerOptions:{target:ts.ScriptTarget.ES2022,
    module:ts.ModuleKind.ESNext, verbatimModuleSyntax:true}, fileName:path.join(cwd,'program.ts')});
  return {diagnostics, syntax:program.getSyntacticDiagnostics(), javascript:emitted.outputText};
}

// Only ECMAScript values and guest-created functions enter the program context.
// No Node globals, module loader, or host objects are passed to user code.
const bootstrap = new Script(`(function(send, definitions) {
  const parse = JSON.parse, encode = JSON.stringify;
  const pending = new Map(); let sequence = 0;
  const domains = {platform:Object.create(null), userSkills:Object.create(null), lazytools:Object.create(null)};
  const emit = value => { const error = send(encode(value)); if (error) throw new Error(error); };
  for (const tool of parse(definitions)) {
    const [domain, namespace, method] = tool.codeName.slice(3).split('.');
    const group = domains[domain][namespace] ??= Object.create(null);
    group[method] = args => {
      const id = String(++sequence);
      const promise = new Promise((resolve, reject) => {
        pending.set(id,{resolve,reject});
        emit({kind:'call',id,tool:tool.tool,arguments:args});
      });
      promise.catch(() => {});
      return promise;
    };
  }
  globalThis.ba = Object.freeze(domains);
  globalThis.text = value => emit({kind:'text',value:value === undefined ? null : value});
  globalThis.artifact = filename => emit({kind:'artifact',filename});
  return {
    pendingCount: () => pending.size,
    respond: line => {
      const message = parse(line), call = pending.get(message.id);
      if (!call) throw new Error('Unknown bridge response');
      pending.delete(message.id);
      if (message.error) {const error = new Error(message.error); error.name='ToolError'; call.reject(error);}
      else call.resolve(message.value);
    }
  };
})`);

async function run(input) {
  const {code, tools = [], declarations, cwd, auditDir, force} = input;
  await mkdir(auditDir,{recursive:true});
  const result = compile(code,declarations,cwd);
  if (result.forbidden || result.diagnostics.length && !force) {
    finish({status:'precheck_error', diagnostics:result.diagnostics, contracts:tools.map(t=>t.declaration)});
    return;
  }
  if (result.syntax.length) {
    finish({status:'compile_error', diagnostics:result.diagnostics});
    return;
  }
  const context = createContext(Object.create(null), {codeGeneration:{strings:false,wasm:false}});
  const install = bootstrap.runInContext(context);
  const bridge = install(encoded => {
    try {
      const message = JSON.parse(encoded);
      if (message.kind === 'artifact') send({kind:'text',value:{artifact:path.resolve(cwd,message.filename)}});
      else send(message);
      return null;
    } catch (error) {
      // Never throw host-realm objects through the program bridge.
      return String(error?.message || error);
    }
  }, JSON.stringify(tools));
  respond = bridge.respond;
  let outcome;
  try {
    const program = new Script('(async function(){\n'+result.javascript+'\n})()', {filename:'__blade_code_mode__.js'});
    await program.runInContext(context);
    outcome = bridge.pendingCount()
      ? {status:'runtime_error',error:'Unawaited tool calls remain; await every tool Promise.'}
      : {status:'completed',diagnostics:force ? result.diagnostics : []};
  } catch (error) {
    outcome = {status:error?.name === 'SyntaxError' ? 'compile_error' : error?.name === 'ToolError' ? 'tool_error' : 'runtime_error',
      error:String(error?.stack || error), diagnostics:force ? result.diagnostics : []};
  }
  finish(outcome);
}

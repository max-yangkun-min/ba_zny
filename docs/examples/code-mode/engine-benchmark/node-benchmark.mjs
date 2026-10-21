import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createContext, Script} from 'node:vm';
import {performance} from 'node:perf_hooks';
const {raw, program} = JSON.parse(readFileSync(process.argv[2], 'utf8'));
let began=performance.now();
const context=createContext(Object.create(null),{codeGeneration:{strings:false,wasm:false}});
const startup=performance.now()-began;
began=performance.now();
new Script('(function(read){globalThis.hostTool=()=>Promise.resolve(JSON.parse(read()));})').runInContext(context)(()=>raw);
const setup=performance.now()-began;
const samples=[];let result;
for(let i=0;i<5;i++){
  began=performance.now();result=await new Script(program).runInContext(context);samples.push(performance.now()-began);
}
began=performance.now();
const imported=await import(pathToFileURL(process.argv[3]).href),ts=imported.default;
const compilerLoad=performance.now()-began;
const code='const data = await hostTool(); let count=0; for(const row of data.bars) if(row.close>=99) count++; text(count);';
const declarations='declare function hostTool(): Promise<{bars:{code:string;close:number}[]}>; declare function text(value:unknown):void;';
const file='/__engine_benchmark__.mts',checks=[];
for(let i=0;i<3;i++){
  began=performance.now();
  const options={target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.NodeNext,moduleResolution:ts.ModuleResolutionKind.NodeNext,strict:true,skipLibCheck:false,types:[],lib:['lib.es2022.d.ts'],noEmit:true};
  const host=ts.createCompilerHost(options),read=host.readFile.bind(host),exists=host.fileExists.bind(host);
  host.readFile=name=>name===file?code+'\n'+declarations+'\nexport {};':read(name);
  host.fileExists=name=>name===file||exists(name);
  const diagnostics=ts.getPreEmitDiagnostics(ts.createProgram([file],options,host));
  if(diagnostics.length)throw new Error(ts.formatDiagnostics(diagnostics,{getCanonicalFileName:x=>x,getCurrentDirectory:()=>process.cwd(),getNewLine:()=> '\n'}));
  ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
  checks.push(performance.now()-began);
}
console.log(JSON.stringify({version:process.version,startup_ms:startup,setup_ms:setup,parse_bridge_compute_ms:samples,result,compiler_load_ms:compilerLoad,strict_check_transpile_ms:checks}));

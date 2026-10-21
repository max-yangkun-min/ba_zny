import type {StrategyFile} from '../../shared/research';
/** Update only declared defaults; strategy logic, parameter types and constraints stay intact. */
export function withParameterDefaults(files:StrategyFile[],values:Record<string,unknown>):StrategyFile[]{
 return files.map(file=>{
  if(file.path!=='strategy.json')return file;
  const manifest=JSON.parse(file.content);
  for(const [key,field] of Object.entries(manifest.inputSchema.properties||{}) as [string,Record<string,unknown>][]) {
   if(values[key]===undefined)delete field.default;
   else field.default=structuredClone(values[key]);
  }
  return {...file,content:JSON.stringify(manifest,null,2)};
 });
}

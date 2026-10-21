import type {StrategyFile,StrategyManifest,ArtifactBlock} from '../../shared/research';
export function previewManifest(files:StrategyFile[]):{manifest:StrategyManifest|null;error:string|null}{
  try{
    const value=JSON.parse(files.find(f=>f.path==='strategy.json')?.content||'');
    if(!value||value.format!==1||typeof value.name!=='string'||typeof value.description!=='string'||!['conditions','flow','dataRequirements','deliveries'].every(k=>Array.isArray(value[k])&&value[k].every((s:unknown)=>typeof s==='string'))||!value.inputSchema||value.inputSchema.type!=='object'||!value.inputSchema.properties&&value.inputSchema.properties!==undefined)throw new Error('invalid');
    return {manifest:value,error:null};
  }catch{return {manifest:null,error:'当前 strategy.json 尚未形成有效说明，暂显示上次保存的业务预览；可继续编辑，保存时会检查完整契约。'};}
}
export function previewExample(text:string):ArtifactBlock[]|null{
  try{
    const value=JSON.parse(text),blocks=Array.isArray(value)?value:[value];
    if(!blocks.length||blocks.length>40||blocks.some(b=>{
      if(!b||typeof b!=='object')return true;
      if(b.type==='markdown')return typeof b.text!=='string';
      if(!['table','chart'].includes(b.type)||!Array.isArray(b.rows)||b.rows.some((r:unknown)=>!r||typeof r!=='object'||Array.isArray(r)))return true;
      const columns=b.type==='table'?b.columns:b.series;
      if(!Array.isArray(columns)||!columns.length||columns.some((c:any)=>!c||typeof c.key!=='string'||typeof c.label!=='string'))return true;
      return b.type==='chart'&&(!['line','bar'].includes(b.chart)||typeof b.x!=='string');
    }))return null;
    return blocks;
  }catch{return null;}
}

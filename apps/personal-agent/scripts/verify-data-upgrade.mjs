import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const options = Object.fromEntries(process.argv.slice(2).filter(arg => arg.startsWith('--') && arg.includes('=')).map(arg => { const at=arg.indexOf('='); return [arg.slice(2,at),arg.slice(at+1)]; }));
assert.ok(options['data-dir'] && options.config && options.module, '需要隔离数据副本、配置与构建模块路径');
const directory=resolve(options['data-dir']);
const digest = value => createHash('sha256').update(value).digest('hex');
function snapshot(columns) {
  const db=new DatabaseSync(join(directory,'assistant.sqlite'),{readOnly:true});
  try {
    const tables=columns ?? Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row=>[row.name,db.prepare(`PRAGMA table_info("${row.name}")`).all().map(column=>column.name)]));
    return Object.fromEntries(Object.entries(tables).map(([table,names])=>{
      const rows=db.prepare(`SELECT ${names.map(name=>`"${name}"`).join(',')} FROM "${table}" ORDER BY rowid`).all();
      return [table,{columns:names,count:rows.length,digest:digest(JSON.stringify(rows))}];
    }));
  }finally{db.close();}
}
function files(path=directory,prefix='') {
  const values={};
  for(const entry of readdirSync(path,{withFileTypes:true})) {
    if(entry.name.startsWith('assistant.sqlite'))continue;
    const name=join(prefix,entry.name),full=join(path,entry.name);
    if(entry.isDirectory())Object.assign(values,files(full,name));
    else if(entry.isFile())values[name]=digest(readFileSync(full));
  }
  return values;
}
const before=snapshot(), beforeFiles=files();
process.argv.push('--no-listen');
const {createApp}=await import(pathToFileURL(resolve(options.module)).href);
const config={...JSON.parse(readFileSync(options.config,'utf8')),dataDir:directory};
const {app}=await createApp(config);await app.close();
const after=snapshot(Object.fromEntries(Object.entries(before).map(([table,entry])=>[table,entry.columns])));
assert.deepEqual(after,before,'原表字段、行数与内容应保留');
assert.deepEqual(files(),beforeFiles,'密钥、附件和其他原文件应保留');
const report={verifiedAt:new Date().toISOString(),directory,preserved:Object.fromEntries(Object.entries(after).map(([table,value])=>[table,{count:value.count,digest:value.digest}])),files:beforeFiles,result:'passed'};
if(options.output)writeFileSync(options.output,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({result:report.result,tables:Object.keys(after).length,files:Object.keys(beforeFiles).length}));

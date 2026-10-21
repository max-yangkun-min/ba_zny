import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtemp,writeFile,rm,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

test('bundled consumers can import the app factory without starting production listeners or creating default data',async()=>{
  const folder=await mkdtemp(fileURLToPath(new URL('../scripts/acceptance/entry-test-',import.meta.url)));
  try{
    const index=fileURLToPath(new URL('../server/index.ts',import.meta.url)).replaceAll('\\','/'),file=join(folder,'consumer.mjs');
    const bundle=await build({stdin:{contents:`import {createApp} from ${JSON.stringify(index)}; console.log('IMPORT_ONLY='+typeof createApp);`,resolveDir:folder},bundle:true,write:false,format:'esm',platform:'node',external:['fastify','@fastify/*','socket.io-client']});
    await writeFile(file,bundle.outputFiles[0].contents);
    const result=await promisify(execFile)(process.execPath,[file],{cwd:folder,timeout:10000});assert.match(result.stdout,/IMPORT_ONLY=function/);assert.deepEqual(await readdir(folder),['consumer.mjs']);
  }finally{await rm(folder,{recursive:true,force:true});}
});

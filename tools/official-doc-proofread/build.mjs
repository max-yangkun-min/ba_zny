import {readFile,writeFile} from 'node:fs/promises';
import {build} from 'esbuild';
const result=await build({entryPoints:['src/editor.js'],bundle:true,minify:true,format:'iife',target:['chrome90','firefox78'],write:false,legalComments:'inline'});
const template=await readFile('src/editor.template.html','utf8');
const script=result.outputFiles[0].text.replaceAll('</script','<'+String.fromCharCode(92)+'/script');
const html=template.replace('/* EDITOR_BUNDLE */',()=>script);
if(Buffer.byteLength(html)>2*1024*1024)throw new Error('Editor exceeds 2 MiB');
await writeFile(new URL('../../builtin/plugins/official-doc-proofread/editor.html', import.meta.url),html);

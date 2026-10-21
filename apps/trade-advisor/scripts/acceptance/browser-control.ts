/** Operator-only acceptance helper. Uses the same owner's existing app binding.
 * Calls the public Blade CLI; never launches a private browser or emits tokens.
 */
import {spawnSync} from 'node:child_process';
import {Store} from '../../server/store.js';
import {V2Store} from '../../server/v2-store.js';
const [directory,sessionId,...args]=process.argv.slice(2);
if(!directory||!sessionId||!args.length)throw new Error('Usage: browser-control.mjs PRIVATE_COPY_DIRECTORY SESSION_ID BROWSER_COMMAND ...');
const store=new Store(directory);
try{
  const owners=store.db.prepare('SELECT owner FROM v2_bindings').all() as {owner:string}[];
  if(owners.length!==1)throw new Error('Requires exactly one authorized application owner');
  const auth=new V2Store(store,directory),binding=auth.binding(owners[0].owner);
  const result=spawnSync('blade',['browser',...args],{encoding:'utf8',timeout:40000,maxBuffer:1024*1024,env:{...process.env,BLADE_API_URL:binding.url,BLADE_API_TOKEN:auth.decrypt(binding.token),BLADE_SESSION_ID:sessionId}});
  if(result.stdout)process.stdout.write(result.stdout);
  if(result.stderr)process.stderr.write(result.stderr);
  if(result.error)throw new Error('Public browser CLI did not complete');
  process.exitCode=result.status??1;
}finally{store.close();}

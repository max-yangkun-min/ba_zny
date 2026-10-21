import {resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadConfig} from './config.js';
import {createApp} from './index.js';
export {createApp} from './index.js';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config=loadConfig();
  const {app} = await createApp(config.dataDir,{config});
  const python = spawn(process.env.TRADE_ADVISOR_PYTHON || 'python3',['scripts/gap_up_server.py','8767'],{stdio:'inherit'});
  let closing = false;
  const close = async () => {if (closing) return;closing=true;python.kill();await app.close();};
  python.on('error',error => {app.log.error(error);void close().then(() => process.exit(1));});
  python.on('exit',() => {if (!closing) void close().then(() => process.exit(1));});
  for (const signal of ['SIGINT','SIGTERM'] as const) process.once(signal,() => {void close().then(() => process.exit(0));});
  try {await app.listen({host:process.env.TRADE_ADVISOR_HOST || '127.0.0.1',port:21031});} catch (error) {await close();throw error;}
}

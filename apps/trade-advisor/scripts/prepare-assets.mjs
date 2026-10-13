import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
execFileSync(process.execPath, ['../../web/packages/agent-react/scripts/gen-embed-styles.mjs'], { stdio: 'inherit' });
copyFileSync('../../web/packages/agent-react/src/style.full.css', 'public/agent-chat.css');

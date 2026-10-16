import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
copyFileSync(require.resolve('@blade-hq/agent-react/style.full.css'), new URL('../public/agent-chat.css', import.meta.url));

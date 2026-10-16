/* Produce a portable HTML artifact without a build system or external assets. */
const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname,name),'utf8');
const html = read('index.html')
  .replace('<link rel="stylesheet" href="styles.css">',()=>`<style>\n${read('styles.css')}\n</style>`)
  .replace('<script src="app.js" defer></script>','')
  .replace('</body>',()=>`<script>\n${read('app.js')}\n</script>\n</body>`);
fs.writeFileSync(path.join(__dirname,'trade-advisor-v2.html'),html);
console.log('Built prototype/trade-advisor-v2.html (offline, standalone).');

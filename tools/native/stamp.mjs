// Writes an import map into site/native/index.html that points every JS
// module at "x.js?v=<content hash>", so browsers (and GitHub Pages' 10-minute
// cache) always load the current code after an update. Run after editing js/.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../site/native');
const jsDir = path.join(ROOT, 'js');
const imports = {};
let mainV = '';
for (const f of fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort()) {
  const v = crypto.createHash('sha1').update(fs.readFileSync(path.join(jsDir, f))).digest('hex').slice(0, 10);
  imports[`./js/${f}`] = `./js/${f}?v=${v}`;
  if (f === 'main.js') mainV = v;
}
const map = `<script type="importmap" id="pv-modules">${JSON.stringify({ imports })}</script>`;
const indexPath = path.join(ROOT, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
html = html.replace(/<script type="importmap" id="pv-modules">.*?<\/script>\n?/s, '');
html = html.replace(/<script type="module" src="js\/main\.js[^"]*"><\/script>/, `${map}\n<script type="module" src="js/main.js?v=${mainV}"></script>`);
fs.writeFileSync(indexPath, html);
console.log('stamped', Object.keys(imports).length, 'modules');

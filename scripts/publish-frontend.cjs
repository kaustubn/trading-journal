// Publish all Vite assets before replacing the single HTML entry point.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const build = path.join(root, 'client', 'dist');
const dest = path.join(root, 'public');
const entry = fs.readFileSync(path.join(build, 'index.html'));
if (!/<script\b[^>]*src="\/assets\/[^"]+\.js"/.test(entry.toString())) throw Error('Missing built application entry');
for (const name of fs.readdirSync(build)) {
  if (name !== 'index.html') fs.cpSync(path.join(build, name), path.join(dest, name), { recursive: true });
}
const tmp = path.join(dest, '.index-' + randomUUID());
fs.writeFileSync(tmp, entry, {flag:'wx'});
fs.renameSync(tmp, path.join(dest, 'index.html'));

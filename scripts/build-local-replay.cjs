// Separate opt-in, offline-only entry. Production never invokes this command.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const {createHash} = require('node:crypto');
const root = path.resolve(__dirname,'..');
if (process.env.LOCAL_REPLAY_ENABLED !== '1' || process.env.NODE_ENV === 'production' ||
    process.env.RENDER || process.argv.length !== 3) {
  throw Error('Local replay is off. Use a private output folder and explicit local opt-in.');
}
const directory = fs.realpathSync(process.argv[2]);
const relative = path.relative(fs.realpathSync(root),directory);
if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+path.sep))) throw Error('Choose a folder outside the checkout.');
const client = createRequire(path.join(root,'client/package.json'));
const bundler = createRequire(client.resolve('vite'))('esbuild');
const result = bundler.buildSync({
  entryPoints:[path.join(root,'client/src/local/Replay.tsx')],bundle:true,write:false,
  target:'es2022',platform:'browser',jsx:'automatic',format:'iife',minify:true,
  define:{'process.env.NODE_ENV':'"production"',LOCAL_REPLAY_ENABLED:'true'}
});
const script = result.outputFiles[0].text.replace(/<\/script/gi,'<\\/script');
const css = fs.readFileSync(path.join(root,'client/src/local/replay.css'),'utf8').replace(/\r\n/g,'\n');
const hash = s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'";
const policy = "default-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; "+
  'script-src '+hash(script)+'; style-src '+hash(css);
const page = '<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+policy+
  '"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Replay | Local practice</title><style>'+css+
  '</style><body><div id="root">Offline file required.</div><script>'+script+'</script></body></html>';
fs.writeFileSync(path.join(directory,'Replay.html'),page,{flag:'wx'});

const path = require('node:path');
const {spawnSync} = require('node:child_process');
const cwd = path.resolve(__dirname,'../client');
const cli = path.join(cwd,'node_modules/vite/bin/vite.js');
const result = spawnSync(process.execPath,[cli,'build','--mode','production'],{cwd,stdio:'inherit',env:{...process.env,NODE_ENV:'production'}});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

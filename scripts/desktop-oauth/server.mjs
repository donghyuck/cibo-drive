import express from 'express';
import {once} from 'node:events';
import {port, proxyRust} from '../native/gateway.mjs';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {withLocalRust} from '../native/local.mjs';

if (!process.env.ATLAS_LOCAL || !process.argv[2]) throw Error('Expected ATLAS_LOCAL and an output path');
const verifier = createHash('sha256').update(process.env.ATLAS_LOCAL).digest('hex');
await withLocalRust(async ({base, closed}) => {
  const server = express().use(proxyRust(base)).listen(port,'127.0.0.1');
  await once(server,'listening');
  try {
    writeFileSync(process.argv[2], 'http://127.0.0.1:'+port, {mode:0o600});
    await Promise.race([closed, new Promise(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    })]);
  } finally { server.close(); server.closeAllConnections(); }
}, verifier);

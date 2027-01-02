import {randomBytes, createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {withLocalRust} from './native/local.mjs';

const password = randomBytes(32).toString('hex');
await withLocalRust(async ({base}) => {
  const child = spawn('python3', ['-B', '-c', `
import sys
from reviewer import exercise
from compare import Client
exercise(Client(sys.argv[1], {'member':''}), sys.stdin.read())
`, base], {cwd:new URL('./load/', import.meta.url), stdio:['pipe','inherit','inherit']});
  child.stdin.end(password);
  const [code] = await once(child, 'close');
  assert.equal(code, 0, 'Rust reviewer OAuth and MCP');
}, createHash('sha256').update(password).digest('hex'));

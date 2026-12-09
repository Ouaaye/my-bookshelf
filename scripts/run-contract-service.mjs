import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dataDir = path.join(root, '.sandbox', 'audit', stamp);
const require = createRequire(import.meta.url);

process.env.OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:9';
process.argv = [
  process.execPath,
  path.join(root, 'src', 'server', 'index.js'),
  '--root', 'tests/fixtures/book',
  '--reader-root', 'tests/fixtures/reader',
  '--data-dir', dataDir
];

console.log(`[ContractServer] data-dir: ${path.relative(root, dataDir)}`);
require('../src/server/index.js').main();

import { pathToFileURL } from 'node:url';
import { readGate7EReceipt } from './gate7-e-transport.mjs';

const NONCE = /^[a-f0-9]{32}$/u;
async function main() {
  const nonce = process.argv[2];
  const mode = process.argv[3];
  const exitCode = Number(process.argv[4]);
  if (typeof nonce !== 'string' || !NONCE.test(nonce) || !['dry-run','execute'].includes(mode) || !Number.isInteger(exitCode)) throw new Error('invalid_arguments');
  const receipt = await readGate7EReceipt(`/tmp/gate7-e-receipts/${nonce}.jsonl`, { nonce, mode, exitCode });
  process.stdout.write(`${JSON.stringify({ receipt_valid:true, nonce, mode, exit_code:exitCode, summaries:receipt.summaries })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { process.exitCode = 1; });

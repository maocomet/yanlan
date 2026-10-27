import { spawn } from 'node:child_process';
import { chmod, mkdir, open, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readGate7ERecord } from './gate7-e-input.mjs';

const MAX_RECEIPT_BYTES = 16 * 1024;
const RECEIPT_VERSION = 1;
const NONCE = /^[a-f0-9]{32}$/u;
const PHASE_A_KEYS = new Set(['phase','ok','model_invocations','services','health','ready','workerIdle','version','dbIdle','testConnected','promptContract','fixtureExact','refreshExact','resolverExact','runtimeExact','tools','echo','unknown','crash','failure']);
const PHASE_B_KEYS = new Set(['phase','ok','model_invocations','success','status','output','fixtureCalls','run','bindingIdle','tool','started','completed','terminal','other','failure']);
const CLEANUP_KEYS = new Set(['phase','done','model_invocations']);

function exactKeys(value, allowed) { return Object.keys(value).every((key) => allowed.has(key)); }
function object(value) { return typeof value === 'object' && value !== null && !Array.isArray(value); }

export function validateGate7EReceiptLines(lines, { nonce, mode, exitCode }) {
  if (!NONCE.test(nonce) || !['dry-run','execute'].includes(mode)) throw new Error('invalid_expectation');
  const parsed = lines.map((line) => { try { return JSON.parse(line); } catch { throw new Error('invalid_receipt_json'); } });
  if (parsed.length < 4 || parsed.length > 5 || !parsed.every(object)) throw new Error('invalid_receipt_lines');
  const [header, ...rest] = parsed;
  if (!exactKeys(header, new Set(['receipt_version','nonce','mode'])) || header.receipt_version !== RECEIPT_VERSION || header.nonce !== nonce || header.mode !== mode) throw new Error('invalid_receipt_header');
  const footer = rest.at(-1);
  if (!exactKeys(footer, new Set(['receipt_end','exit_code'])) || footer.receipt_end !== true || footer.exit_code !== exitCode) throw new Error('invalid_receipt_footer');
  const summaries = rest.slice(0, -1);
  const phases = summaries.map((entry) => entry.phase);
  if (phases.at(-1) !== 'cleanup' || phases.filter((phase) => phase === 'cleanup').length !== 1 || phases.filter((phase) => phase === 'A').length !== 1 || phases.filter((phase) => phase === 'B').length > 1) throw new Error('invalid_receipt_order');
  if (mode === 'dry-run' && phases.includes('B')) throw new Error('unexpected_phase_b');
  if (mode === 'execute' && exitCode === 0 && !phases.includes('B')) throw new Error('missing_phase_b');
  for (const summary of summaries) {
    const allowed = summary.phase === 'A' ? PHASE_A_KEYS : summary.phase === 'B' ? PHASE_B_KEYS : summary.phase === 'cleanup' ? CLEANUP_KEYS : undefined;
    if (allowed === undefined || !exactKeys(summary, allowed)) throw new Error('invalid_summary_schema');
    if (!Number.isInteger(summary.model_invocations) || ![0, 1].includes(summary.model_invocations)) throw new Error('invalid_invocation_count');
  }
  const phaseA = summaries.find((entry) => entry.phase === 'A');
  const cleanup = summaries.at(-1);
  if (mode === 'dry-run' && (phaseA.model_invocations !== 0 || cleanup.model_invocations !== 0)) throw new Error('unexpected_invocation');
  return { header, summaries, footer };
}

export async function readGate7EReceipt(path, expectation, options = {}) {
  const metadata = await stat(path);
  const expectedUid = options.expectedUid ?? 0;
  const expectedMode = options.expectedMode ?? 0o600;
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? 5 * 60_000;
  if (metadata.uid !== expectedUid || (metadata.mode & 0o777) !== expectedMode) throw new Error('unsafe_receipt_permissions');
  if (metadata.mtimeMs - now > 1_000 || now - metadata.mtimeMs > maxAgeMs) throw new Error('stale_receipt');
  if (metadata.size < 1 || metadata.size > MAX_RECEIPT_BYTES) throw new Error('invalid_receipt_size');
  const bytes = await readFile(path);
  if (bytes.length !== metadata.size || bytes.at(-1) !== 0x0a) throw new Error('truncated_receipt');
  const lines = bytes.toString('utf8').trimEnd().split('\n');
  return validateGate7EReceiptLines(lines, expectation);
}

export async function runGate7ETransport({ input, output, nonce, runnerPath, receiptDir }) {
  if (!NONCE.test(nonce)) throw new Error('invalid_nonce');
  const record = await readGate7ERecord(input);
  await mkdir(receiptDir, { recursive: true, mode: 0o700 });
  await chmod(receiptDir, 0o700);
  const child = spawn(process.execPath, [runnerPath], { shell: false, stdio: ['pipe','pipe','pipe'] });
  child.stdin.end(`${JSON.stringify(record)}\n`);
  let stdout = Buffer.alloc(0);
  let stderrBytes = 0;
  child.stdout.on('data', (chunk) => {
    const bytes = Buffer.from(chunk);
    stdout = Buffer.concat([stdout, bytes]);
    if (stdout.length > MAX_RECEIPT_BYTES) child.kill('SIGTERM');
    output.write(bytes);
  });
  child.stderr.on('data', (chunk) => { stderrBytes += Buffer.byteLength(chunk); if (stderrBytes > MAX_RECEIPT_BYTES) child.kill('SIGTERM'); });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code) => resolve(code ?? 1)); });
  if (stdout.length > MAX_RECEIPT_BYTES) throw new Error('receipt_too_large');
  const summaryLines = stdout.toString('utf8').trimEnd().split('\n').filter(Boolean);
  const header = JSON.stringify({ receipt_version: RECEIPT_VERSION, nonce, mode: record.mode });
  const footer = JSON.stringify({ receipt_end: true, exit_code: exitCode });
  const receiptLines = [header, ...summaryLines, footer];
  validateGate7EReceiptLines(receiptLines, { nonce, mode: record.mode, exitCode });
  const finalPath = join(receiptDir, `${nonce}.jsonl`);
  const temporaryPath = join(receiptDir, `.${nonce}.tmp`);
  const handle = await open(temporaryPath, 'wx', 0o600);
  try { await handle.writeFile(`${receiptLines.join('\n')}\n`, { encoding: 'utf8' }); await handle.sync(); } finally { await handle.close(); }
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, finalPath);
  return { exitCode, finalPath };
}

async function main() {
  const nonceIndex = process.argv.indexOf('--nonce');
  const nonce = nonceIndex >= 0 ? process.argv[nonceIndex + 1] : undefined;
  if (typeof nonce !== 'string') throw new Error('missing_nonce');
  const here = dirname(fileURLToPath(import.meta.url));
  const result = await runGate7ETransport({ input: process.stdin, output: process.stdout, nonce, runnerPath: join(here, 'gate7-e-runner.mjs'), receiptDir: '/tmp/gate7-e-receipts' });
  process.exitCode = result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { process.exitCode = 1; });

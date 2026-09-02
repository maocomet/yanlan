const DEFAULT_LIMIT = 4096;

export function parseGate7ERecord(line, limit = DEFAULT_LIMIT) {
  if (Buffer.byteLength(line, 'utf8') > limit) throw new Error('input_too_large');
  let value;
  try { value = JSON.parse(line); } catch { throw new Error('invalid_json'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid_input');
  const keys = Object.keys(value).sort();
  if (value.mode === 'dry-run') {
    if (keys.length !== 1 || keys[0] !== 'mode') throw new Error('invalid_input');
    return { mode: 'dry-run' };
  }
  if (value.mode === 'execute') {
    if (keys.length !== 2 || keys[0] !== 'mode' || keys[1] !== 'prompt') throw new Error('invalid_input');
    if (typeof value.prompt !== 'string' || value.prompt.length < 1 || value.prompt.length > 512 || /[\u0000\r\n]/u.test(value.prompt)) throw new Error('invalid_prompt');
    return { mode: 'execute', prompt: value.prompt };
  }
  throw new Error('invalid_mode');
}

export async function readGate7ERecord(stream, limit = DEFAULT_LIMIT) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of stream) {
    bytes = Buffer.concat([bytes, Buffer.from(chunk)]);
    if (bytes.length > limit + 1) throw new Error('input_too_large');
    const newline = bytes.indexOf(0x0a);
    if (newline < 0) continue;
    const tail = bytes.subarray(newline + 1);
    if (tail.some((value) => ![0x20, 0x09, 0x0d].includes(value))) throw new Error('extra_record');
    return parseGate7ERecord(bytes.subarray(0, newline).toString('utf8').replace(/\r$/u, ''), limit);
  }
  throw new Error('truncated_input');
}

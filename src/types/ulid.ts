import { randomBytes } from 'node:crypto';

/**
 * ULID（Crockford Base32，26 字符）：48 位时间戳 + 80 位安全随机。
 * 用于 request_id / 资源 id（第二关 §2.5 / 第三关 §2.2）。使用 Node 标准 crypto。
 */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function encodeCrockford128(buf: Buffer): string {
  let out = '';
  let acc = 0n;
  let bits = 0;
  for (const byte of buf) {
    acc = (acc << 8n) | BigInt(byte);
    bits += 8;
    while (bits >= 5) {
      const idx = Number((acc >> BigInt(bits - 5)) & 0x1fn);
      out += CROCKFORD[idx]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    const idx = Number((acc << BigInt(5 - bits)) & 0x1fn);
    out += CROCKFORD[idx]!;
  }
  return out;
}

export function ulid(): string {
  const now = Date.now();
  const time = Buffer.alloc(6);
  time[0] = (now / 0x1_00_00_00_00_00) % 256;
  time[1] = (now / 0x1_00_00_00_00) % 256;
  time[2] = (now / 0x1_00_00_00) % 256;
  time[3] = (now / 0x1_00_00) % 256;
  time[4] = (now / 0x1_00) % 256;
  time[5] = now % 256;

  const rand = randomBytes(10);
  return encodeCrockford128(Buffer.concat([time, rand]));
}

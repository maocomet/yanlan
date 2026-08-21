import { describe, expect, it } from 'vitest';
import { SseStreamParser } from '../src/external/sse-parser.js';

describe('External Runtime SSE parser', () => {
  it('兼容 CRLF 帧分隔，不残留 carriage return', () => {
    const parser = new SseStreamParser();
    const frames = parser.push(
      'event: started\r\ndata: {"generation_id":"g1"}\r\n\r\n' +
        'event: done\r\ndata: {"generation_id":"g1","status":"completed"}\r\n\r\n',
    );
    expect(frames).toEqual([
      { id: undefined, event: 'started', data: '{"generation_id":"g1"}' },
      { id: undefined, event: 'done', data: '{"generation_id":"g1","status":"completed"}' },
    ]);
  });

  it('CRLF 被拆在两个网络 chunk 时仍正确解析', () => {
    const parser = new SseStreamParser();
    expect(parser.push('event: done\r\ndata: {}\r')).toEqual([]);
    expect(parser.push('\n\r\n')).toEqual([{ id: undefined, event: 'done', data: '{}' }]);
  });
});

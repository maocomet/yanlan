import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, it, expect } from 'vitest';
describe('diary foreground usage tracker', () => {
  it('pauses in background and when idle, resumes on interaction, and stops on logout', async () => {
    let now = 1800000000000,
      interval: () => void = () => {};
    const events = new Map<string, () => void>(),
      posts: Array<{ started_at: number; ended_at: number }> = [];
    const document = {
      visibilityState: 'visible',
      addEventListener: (e: string, fn: () => void) => events.set(e, fn),
      removeEventListener: (e: string) => events.delete(e),
    };
    const context = {
      window: {} as Record<string, unknown>,
      document,
      Intl,
      Date,
      encodeURIComponent,
      setInterval: (fn: () => void) => {
        interval = fn;
        return 1;
      },
      clearInterval: () => {
        interval = () => {};
      },
    };
    vm.runInNewContext(readFileSync('ui/diary/usage.js', 'utf8'), context);
    const Tracker = context.window.YanlanDiaryUsage as new (args: unknown) => {
      start: () => void;
      flush: () => Promise<void>;
      stop: () => void;
      label: () => string;
    };
    const tracker = new Tracker({
      now: () => now,
      changed: () => {},
      api: async (
        path: string,
        opts?: { body: { started_at: number; ended_at: number } },
      ) => {
        if (opts) posts.push(opts.body);
        return path.includes('/today')
          ? {
              usage: {
                seconds: posts.reduce(
                  (n, p) => n + p.ended_at - p.started_at,
                  0,
                ),
              },
            }
          : { recorded: true };
      },
    });
    tracker.start();
    now += 10000;
    document.visibilityState = 'hidden';
    await tracker.flush();
    expect(posts[0]!.ended_at - posts[0]!.started_at).toBe(10);
    now += 120000;
    await tracker.flush();
    expect(posts).toHaveLength(1);
    document.visibilityState = 'visible';
    events.get('pointerdown')!();
    for (let i = 0; i < 22; i++) {
      now += 15000;
      await tracker.flush();
    }
    const counted = posts.reduce((n, p) => n + p.ended_at - p.started_at, 0);
    expect(counted).toBe(310);
    now += 15000;
    await tracker.flush();
    expect(posts.reduce((n, p) => n + p.ended_at - p.started_at, 0)).toBe(
      counted,
    );
    events.get('keydown')!();
    now += 15000;
    await tracker.flush();
    expect(posts.at(-1)!.ended_at - posts.at(-1)!.started_at).toBe(15);
    expect(tracker.label()).toContain('5 分钟');
    tracker.stop();
    const length = posts.length;
    interval();
    await tracker.flush();
    expect(posts).toHaveLength(length);
    expect(events.size).toBe(0);
  });
});

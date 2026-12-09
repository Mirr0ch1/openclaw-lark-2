import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
const require = createRequire(import.meta.url);
const { withFeishuReplyDispatcher } = require('../../src/messaging/inbound/reply-dispatch-lifecycle.js');

describe('reply dispatcher lifecycle host compatibility', () => {
  it('delegates to the host wrapper with its original receiver and options', async () => {
    const params = { dispatcher: {}, run: async () => 42, onSettled: vi.fn() };
    const reply = { withReplyDispatcher: vi.fn(async function (this: any, p: any) {
      expect(this).toBe(reply);
      expect(p).toBe(params);
      const result = await p.run();
      await p.onSettled();
      return result;
    }), settleReplyDispatcher: vi.fn() };
    await expect(withFeishuReplyDispatcher({ channel: { reply } }, params)).resolves.toBe(42);
    expect(params.onSettled).toHaveBeenCalledOnce();
    expect(reply.settleReplyDispatcher).not.toHaveBeenCalled();
  });

  for (const mode of ['settle primitive', 'legacy dispatcher']) {
    describe(mode, () => {
      function fixture(runError?: Error, cleanupError?: Error) {
        const events: string[] = [];
        const dispatcher = { markComplete: () => { events.push('complete'); },
          waitForIdle: async () => { events.push('drain'); if (cleanupError) throw cleanupError; } };
        const onSettled = vi.fn(async () => { events.push('card-complete'); });
        const reply = mode === 'settle primitive' ? {
          settleReplyDispatcher: async (p: any) => {
            try { p.dispatcher.markComplete(); await p.dispatcher.waitForIdle(); events.push('core-cleanup'); }
            finally { await p.onSettled?.(); }
          },
        } : {};
        return { events, onSettled, invoke: () => withFeishuReplyDispatcher({ channel: { reply } }, {
          dispatcher, onSettled,
          run: async () => { events.push('run'); if (runError) throw runError; return 42; },
        }) };
      }
      it('drains before closing the card and returns the resolver result', async () => {
        const f = fixture();
        await expect(f.invoke()).resolves.toBe(42);
        expect(f.events).toEqual(mode === 'settle primitive'
          ? ['run', 'complete', 'drain', 'core-cleanup', 'card-complete']
          : ['run', 'complete', 'drain', 'card-complete']);
      });
      it('cleans up on resolver failure', async () => {
        const error = new Error('resolver');
        const f = fixture(error);
        await expect(f.invoke()).rejects.toBe(error);
        expect(f.onSettled).toHaveBeenCalledOnce();
        expect(f.events).toContain('drain');
      });
      it('surfaces cleanup failure after successful dispatch', async () => {
        const error = new Error('cleanup');
        const f = fixture(undefined, error);
        await expect(f.invoke()).rejects.toBe(error);
        expect(f.onSettled).toHaveBeenCalledOnce();
      });
      it('preserves the resolver failure when cleanup also fails', async () => {
        const error = new Error('resolver');
        const f = fixture(error, new Error('cleanup'));
        await expect(f.invoke()).rejects.toBe(error);
        expect(f.onSettled).toHaveBeenCalledOnce();
      });
    });
  }
});

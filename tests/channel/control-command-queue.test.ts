import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
const require = createRequire(import.meta.url);
const { resolveFeishuQueueLane } = require('../../src/channel/queue-lane.js');
const abortDetect = require('../../src/channel/abort-detect.js');
const isCommand = (s: string) => /^\/(new|reset|stop|status|skill)(?:\s|$)/i.test(s);
let sequence = 0;
function event(text: string, extra: any = {}) {
  return { sender: { sender_id: { open_id: 'sender' } }, message: {
    message_id: `m${++sequence}`, chat_id: 'chat', chat_type: 'p2p', message_type: 'text',
    content: JSON.stringify({ text }), create_time: String(Date.now()), ...extra,
  } };
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
function load(relative: string, deps: Record<string, any>) {
  const exports = {};
  runInNewContext(readFileSync(new URL(`../../src/${relative}.js`, import.meta.url), 'utf8'), {
    exports, require: (name: string) => deps[name] ?? {}, AbortController, Date, Map, Promise,
  });
  return exports as any;
}
function harness(handle: (p: any) => Promise<void>) {
  const queue = load('channel/chat-queue', {
    'openclaw/plugin-sdk/time-runtime': { raceWithTimeout: (task: () => unknown) => task() },
  });
  const handler = vi.fn(handle);
  const handlers = load('channel/event-handlers', {
    './chat-queue.js': queue,
    './queue-lane.js': { resolveFeishuQueueLane },
    './abort-detect.js': abortDetect,
    '../messaging/inbound/handler.js': { handleFeishuMessage: handler },
    '../core/lark-ticket.js': { withTicket: (_: unknown, run: () => unknown) => run() },
    '../core/lark-logger.js': { larkLogger: () => ({}) },
    '../messaging/inbound/dedup.js': { isMessageExpired: () => false },
    '../messaging/inbound/dedupe-key.js': { resolveFeishuMessageDedupeKey: (e: any) => e.message.message_id },
  });
  const seen = new Set();
  const ctx: any = { accountId: 'a', cfg: {}, lark: { account: {}, botOpenId: 'bot' },
    log: vi.fn(), error: vi.fn(), isControlCommand: isCommand,
    messageDedup: { claim: async (key: string, account: string) => {
      const id = `${account}:${key}`;
      if (seen.has(id)) return { claimed: false };
      seen.add(id);
      return { claimed: true, handle: { commit: vi.fn(async () => true), release: vi.fn() } };
    } },
    inboundDebouncer: { shouldBuffer: vi.fn(() => false), enqueue: vi.fn(async () => {}) },
  };
  return { ctx, queue, handler, handlers, send: (e: any, context = ctx) => handlers.handleMessageEvent(context, e) };
}

describe('control command lane classification', () => {
  it.each([['/new', 'commands'], ['/reset', 'commands'], ['/status', 'commands'],
    ['/stop', 'control'], ['停止', 'control'], ['hello', 'normal'],
    ['please /new', 'normal'], ['/newer', 'normal'], ['@_user_1 /new', 'normal']])('%s -> %s', (text, lane) => {
    expect(resolveFeishuQueueLane(event(text), 'bot', isCommand)).toBe(lane);
  });
  it('only removes this bot mention', () => {
    expect(resolveFeishuQueueLane(event('@_user_1 /new', {
      mentions: [{ key: '@_user_1', id: { open_id: 'bot' } }],
    }), 'bot', isCommand)).toBe('commands');
  });
  it('supports plain rich-text commands without interpreting code or media', () => {
    for (const body of [{ content: [[{ tag: 'text', text: '/new' }]] },
      { zh_cn: { title: '', content: [[{ tag: 'at', user_id: 'bot' }, { tag: 'text', text: '/reset' }]] } }]) {
      expect(resolveFeishuQueueLane(event('', { message_type: 'post', content: JSON.stringify(body) }), 'bot', isCommand)).toBe('commands');
    }
    expect(resolveFeishuQueueLane(event('', { message_type: 'post', content: JSON.stringify({
      content: [[{ tag: 'code_block', text: '/new' }]],
    }) }), 'bot', isCommand)).toBe('normal');
  });
  it('falls back safely for malformed messages and unavailable detectors', () => {
    expect(resolveFeishuQueueLane(event('', { content: '{' }), 'bot', isCommand)).toBe('normal');
    expect(resolveFeishuQueueLane(event('/new'), 'bot', () => { throw new Error('unavailable'); })).toBe('normal');
  });
});

describe('event admission uses independent FIFO lanes', () => {
  it('admits /new during a blocked reply, serializes /reset, and keeps /stop independent', async () => {
    const normal = gate(), command = gate();
    const started: string[] = [];
    const h = harness(async ({ event: e }) => {
      const text = JSON.parse(e.message.content).text;
      started.push(text);
      if (text === 'long task') await normal.promise;
      if (text === '/new') await command.promise;
    });
    try {
      await h.send(event('long task'));
      await h.send(event('next normal'));
      await h.send(event('/new'));
      await h.send(event('/reset'));
      await h.send(event('/stop'));
      await vi.waitFor(() => expect(started).toEqual(['long task', '/new', '/stop']));
      expect(h.ctx.inboundDebouncer.shouldBuffer).toHaveBeenCalledTimes(2);
      command.resolve();
      await vi.waitFor(() => expect(started).toContain('/reset'));
      expect(started).not.toContain('next normal');
      normal.resolve();
      await vi.waitFor(() => expect(started).toContain('next normal'));
      expect(h.ctx.error).not.toHaveBeenCalled();
    } finally { normal.resolve(); command.resolve(); }
  });
  it('preserves handler identity, deduplication, and account/chat/root-topic isolation', async () => {
    const blocked = gate();
    const h = harness(async ({ event: e, accountId }) => {
      if (accountId === 'a' && e.message.chat_id === 'chat' && e.message.root_id === 'root1') await blocked.promise;
    });
    const first = event('/new', { root_id: 'root1' });
    try {
      await h.send(first);
      await h.send(first); // same transport delivery is not a second reset
      await h.send(event('/new', { root_id: 'root2' }));
      await h.send(event('/new', { root_id: 'root1', chat_id: 'other' }));
      await h.send(event('/new', { root_id: 'root1' }), { ...h.ctx, accountId: 'b' });
      await vi.waitFor(() => expect(h.handler).toHaveBeenCalledTimes(4));
      expect(h.handler.mock.calls[0][0]).toMatchObject({ event: first, accountId: 'a', cfg: h.ctx.cfg });
    } finally { blocked.resolve(); }
  });
  it('does not invoke the pre-queue abort fast path for /new', async () => {
    const block = gate();
    const h = harness(async ({ event: e }) => { if (JSON.parse(e.message.content).text === 'long') await block.promise; });
    const abort = vi.fn(), abortCard = vi.fn(async () => {});
    try {
      await h.send(event('long'));
      h.queue.registerActiveDispatcher(h.queue.buildQueueKey('a', 'chat'), { abortController: { abort }, abortCard });
      await h.send(event('/new'));
      expect(abort).not.toHaveBeenCalled();
      expect(abortCard).not.toHaveBeenCalled();
      await h.send(event('/stop'));
      expect(abort).toHaveBeenCalledOnce();
      expect(abortCard).toHaveBeenCalledOnce();
    } finally { block.resolve(); }
  });
  it('keeps durable adoption on the same path and abandons cancelled flushes', async () => {
    const h = harness(async () => {});
    const claim = { commit: vi.fn(), release: vi.fn() };
    const lifecycle = { abortSignal: new AbortController().signal, onAdopted: vi.fn(async () => {}) };
    await h.handlers.dispatchFeishuMessage(h.ctx, event('/new'), claim, lifecycle);
    expect(lifecycle.onAdopted).toHaveBeenCalledOnce();
    expect(claim.commit).not.toHaveBeenCalled();
    const abort = new AbortController(); abort.abort();
    const onAbandoned = vi.fn(async () => {});
    const count = h.handler.mock.calls.length;
    await h.handlers.dispatchFeishuMessage(h.ctx, event('/new'), claim, { abortSignal: abort.signal, onAbandoned });
    expect(onAbandoned).toHaveBeenCalledOnce();
    expect(h.handler).toHaveBeenCalledTimes(count);
  });
  it('recovers a command lane after task rejection', async () => {
    const h = harness(async () => {});
    const params = { accountId: 'a', chatId: 'chat', lane: 'commands', taskTimeoutMs: 0 };
    await expect(h.queue.enqueueFeishuChatTask({ ...params, task: async () => { throw new Error('denied'); } }).promise).rejects.toThrow('denied');
    await expect(h.queue.enqueueFeishuChatTask({ ...params, task: async () => {} }).promise).resolves.toBeUndefined();
  });
});

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// Load the real CJS pipeline with transport/SDK boundaries replaced. This keeps
// the regression runnable in checkouts without a globally installed OpenClaw.
function fixture(text: string, authorized = true, chatId = 'oc_chat', group = false, overrides: any = {}) {
  const finalized: any[] = [];
  const buffered = vi.fn(async () => {});
  const normal = overrides.normal ?? vi.fn(async () => ({ queuedFinal: false, counts: { final: 0 } }));
  const completeCard = vi.fn();
  const idleCard = vi.fn();
  const unregister = vi.fn();
  const detect = vi.fn((body: string) => /^\/(new|reset|stop|status)(?:\s|$)/.test(body));
  const ctx = { content: text, chatId, messageId: 'om_1', senderId: 'ou_sender',
    senderName: 'Sender', chatType: group ? 'group' : 'p2p', mentions: [],
    mentionAll: false, resources: [], threadId: group ? 'topic_1' : undefined };
  const cfg = {};
  const dc: any = { ctx, isGroup: group, isThread: group, commandAuthorized: authorized,
    account: { accountId: 'acct', config: {} }, accountScopedCfg: cfg, globalConfig: cfg,
    route: { agentId: 'main', accountId: 'acct', sessionKey: 'agent:main:feishu:test' },
    threadSessionKey: group ? 'agent:main:feishu:test:thread:topic_1' : undefined,
    feishuFrom: 'feishu:ou_sender', feishuTo: group ? 'chat:oc_chat' : 'user:ou_sender',
    envelopeOptions: {}, log: vi.fn(), error: vi.fn(),
    core: { channel: { commands: { isControlCommandMessage: detect }, reply: {
      finalizeInboundContext: (payload: any) => { finalized.push(payload); return payload; },
      formatAgentEnvelope: ({ body }: any) => `Envelope: ${body}`,
      dispatchReplyWithBufferedBlockDispatcher: buffered,
      dispatchReplyFromConfig: normal,
      ...overrides.reply,
    } } },
  };
  const noop = () => {};
  const deps: Record<string, any> = {
    'openclaw/plugin-sdk/reply-history': {
      buildPendingHistoryContextFromMap: ({ currentMessage }: any) => currentMessage,
      clearHistoryEntriesIfEnabled: noop,
    },
    '../../core/lark-logger.js': { larkLogger: () => ({ info: noop }) },
    '../../core/lark-ticket.js': { ticketElapsed: () => 0 },
    '../../core/comment-target.js': { isCommentTarget: (id: string) => id.startsWith('comment:') },
    '../../core/synthetic-target.js': { isSyntheticTarget: () => false },
    '../../core/targets.js': { encodeFeishuRouteTarget: () => 'thread-target' },
    '../../channel/chat-queue.js': { threadScopedKey: (key: string) => key,
      buildQueueKey: () => 'queue-key', registerActiveDispatcher: noop, unregisterActiveDispatcher: unregister },
    '../../channel/abort-detect.js': { isLikelyAbortText: (s: string) => s === '/stop', isConversationStopIntent: () => false },
    '../../channel/command-menu.js': { resolveFeishuCommandMenu: async () => undefined },
    '../../card/tool-use-config.js': { resolveToolUseDisplayConfig: async () => ({ showToolUse: false }) },
    '../../card/tool-use-trace-store.js': { clearToolUseTraceRun: noop, startToolUseTraceRun: noop },
    '../../card/reply-dispatcher.js': { createFeishuReplyDispatcher: () => ({
      dispatcher: overrides.dispatcher ?? { waitForIdle: async () => {} }, replyOptions: {},
      markFullyComplete: completeCard, markDispatchIdle: idleCard,
    }) },
    './dispatch-context.js': { buildDispatchContext: () => dc, resolveThreadSessionKey: async () => dc.threadSessionKey },
    './bot-content.js': { resolveFeishuReplyRouting: async () => ({}), resolveBotPeerForMention: () => undefined },
    './sentinel-store.js': { getSentinelStore: () => ({ consumeSentinels: () => [] }) },
    './mention.js': { nonBotMentions: () => [], mentionedBot: () => false },
  };
  function load(name: string) {
    const exports = {};
    runInNewContext(readFileSync(new URL(`../../src/messaging/inbound/${name}.js`, import.meta.url), 'utf8'), {
      exports, require: (key: string) => deps[key] ?? {}, AbortController, Date,
    });
    return exports as any;
  }
  const builders = load('dispatch-builders');
  deps['./dispatch-builders.js'] = builders;
  deps['./reply-dispatch-lifecycle.js'] = load('reply-dispatch-lifecycle');
  deps['./dispatch-commands.js'] = load('dispatch-commands');
  const dispatch = load('dispatch');
  return { finalized, buffered, normal, detect, dc, builders, completeCard, idleCard, unregister,
    permission: () => deps['./dispatch-commands.js'].dispatchPermissionNotification(dc, { grantUrl: 'https://example.test' }),
    run: () => dispatch.dispatchToAgent({ ctx, account: dc.account, commandAuthorized: authorized,
      mediaPayload: {}, historyLimit: 0, chatHistories: new Map() }) };
}

describe('text command source reaches core finalization', () => {
  it.each(['/new', '/new model', '/reset', '/stop', '/status'])('marks %s before command dispatch', async text => {
    const f = fixture(text);
    await f.run();
    expect(f.finalized).toHaveLength(1);
    expect(f.finalized[0]).toMatchObject({ CommandSource: 'text', CommandBody: text,
      RawBody: text, CommandAuthorized: true, AccountId: 'acct' });
    expect(f.finalized[0].Body).toContain('Sender:');
    expect(f.detect).toHaveBeenCalledExactlyOnceWith(text, f.dc.accountScopedCfg);
    expect(f.buffered).toHaveBeenCalledOnce();
    expect(f.normal).not.toHaveBeenCalled();
  });
  it('preserves denial instead of granting command authority', async () => {
    const f = fixture('/new', false);
    await f.run();
    expect(f.finalized[0]).toMatchObject({ CommandSource: 'text', CommandAuthorized: false });
  });
  it('preserves group topic routing', async () => {
    const f = fixture('/reset', true, 'oc_chat', true);
    await f.run();
    expect(f.finalized[0]).toMatchObject({ CommandSource: 'text', ChatType: 'group',
      SessionKey: 'agent:main:feishu:test:thread:topic_1', OriginatingTo: 'thread-target' });
  });
  it('keeps normal messages on normal dispatch without a text-command source', async () => {
    const f = fixture('hello');
    await f.run();
    expect(f.finalized[0].CommandSource).toBeUndefined();
    expect(f.normal).toHaveBeenCalledOnce();
    expect(f.buffered).not.toHaveBeenCalled();
  });
  it('keeps comment text out of IM command routing', async () => {
    const f = fixture('/new', true, 'comment:doc');
    await f.run();
    expect(f.finalized[0].CommandSource).toBeUndefined();
    expect(f.detect).not.toHaveBeenCalled();
    expect(f.buffered).toHaveBeenCalledOnce();
  });
  it('does not inherit the triggering command source for permission notifications', () => {
    const f = fixture('/new');
    const payload = f.builders.buildInboundPayload(f.dc, {
      body: 'permission warning', bodyForAgent: 'permission warning', rawBody: 'permission warning',
      commandBody: 'permission warning', senderName: 'system', senderId: 'system',
      messageSid: 'om_1:permission-error', wasMentioned: false,
    });
    expect(payload.CommandSource).toBeUndefined();
  });
});

describe('low-level dispatch owns core settlement', () => {
  function host() {
    let cleanupPending = true;
    const tasks = [async () => { cleanupPending = false; }];
    const dispatcher = { waitForIdle: vi.fn(async () => {}), markComplete: vi.fn() };
    const reply = { settleReplyDispatcher: vi.fn(async ({ dispatcher, onSettled }: any) => {
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      for (const task of tasks.splice(0)) await task();
      await onSettled?.();
    }) };
    return { dispatcher, reply, pending: () => cleanupPending };
  }
  it('releases registered cleanup before reporting normal dispatch complete', async () => {
    const h = host();
    const f = fixture('hello', true, 'oc_chat', false, h);
    await f.run();
    expect(h.reply.settleReplyDispatcher).toHaveBeenCalledOnce();
    expect(h.pending()).toBe(false);
    expect(h.dispatcher.markComplete).toHaveBeenCalledOnce();
    expect(f.completeCard).toHaveBeenCalledOnce();
    expect(f.idleCard).toHaveBeenCalledOnce();
    expect(f.unregister).toHaveBeenCalledWith('queue-key');
  });
  it('settles failed dispatch and unregisters the active dispatcher', async () => {
    const h = host();
    const error = new Error('resolver failed');
    const f = fixture('hello', true, 'oc_chat', false, {
      ...h, normal: vi.fn(async () => { throw error; }),
    });
    await expect(f.run()).rejects.toBe(error);
    expect(h.pending()).toBe(false);
    expect(f.completeCard).toHaveBeenCalledOnce();
    expect(f.idleCard).toHaveBeenCalledOnce();
    expect(f.unregister).toHaveBeenCalledOnce();
  });
  it('also settles permission notification dispatchers', async () => {
    const h = host();
    const f = fixture('/new', true, 'oc_chat', false, h);
    await f.permission();
    expect(h.pending()).toBe(false);
    expect(h.reply.settleReplyDispatcher).toHaveBeenCalledOnce();
    expect(f.completeCard).toHaveBeenCalledOnce();
  });
  it('does not wrap system commands which already own buffered settlement', async () => {
    const h = host();
    const f = fixture('/new', true, 'oc_chat', false, h);
    await f.run();
    expect(f.buffered).toHaveBeenCalledOnce();
    expect(h.reply.settleReplyDispatcher).not.toHaveBeenCalled();
  });
});

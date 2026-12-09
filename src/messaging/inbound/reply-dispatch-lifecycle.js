"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.withFeishuReplyDispatcher = withFeishuReplyDispatcher;

/**
 * Low-level dispatch callers own settlement, including core's registered
 * post-delivery tasks. waitForIdle alone only drains the transport chains.
 * Prefer the host wrapper so cleanup uses the host's dispatcher task registry.
 */
async function withFeishuReplyDispatcher(core, params) {
    const reply = core.channel.reply;
    if (typeof reply.withReplyDispatcher === 'function') {
        return reply.withReplyDispatcher(params);
    }
    // Older hosts may expose only the settlement primitive, or only the
    // dispatcher methods. Keep those hosts working without importing a second
    // copy of the SDK (and therefore a different cleanup registry).
    let result;
    let runFailed = false;
    let runError;
    try {
        result = await params.run();
    }
    catch (error) {
        runFailed = true;
        runError = error;
    }
    let cleanupFailed = false;
    let cleanupError;
    try {
        if (typeof reply.settleReplyDispatcher === 'function') {
            await reply.settleReplyDispatcher({ dispatcher: params.dispatcher, onSettled: params.onSettled });
        }
        else {
            try {
                params.dispatcher.markComplete?.();
                await params.dispatcher.waitForIdle();
            }
            finally {
                await params.onSettled?.();
            }
        }
    }
    catch (error) {
        cleanupFailed = true;
        cleanupError = error;
    }
    // Preserve the resolver's failure when teardown also fails, matching core's
    // withReplyDispatcher contract. Successful dispatch must surface cleanup errors.
    if (runFailed) throw runError;
    if (cleanupFailed) throw cleanupError;
    return result;
}

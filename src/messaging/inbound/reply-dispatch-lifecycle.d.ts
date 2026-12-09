import { LarkClient } from '../../core/lark-client';

export declare function withFeishuReplyDispatcher<T>(core: typeof LarkClient.runtime, params: {
    dispatcher: { waitForIdle: () => Promise<unknown>; markComplete?: () => void };
    run: () => Promise<T>;
    onSettled?: () => void | Promise<void>;
}): Promise<T>;

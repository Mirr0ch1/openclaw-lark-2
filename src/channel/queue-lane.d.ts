import type { FeishuMessageEvent } from '../messaging/types';
export type FeishuQueueLane = 'normal' | 'commands' | 'control';
/** Scheduling only; does not authorize or execute a command. */
export declare function resolveFeishuQueueLane(event: FeishuMessageEvent, botOpenId?: string,
    isControlCommand?: (text: string) => boolean): FeishuQueueLane;

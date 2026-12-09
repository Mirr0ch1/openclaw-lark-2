"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveFeishuQueueLane = resolveFeishuQueueLane;
const abort_detect_1 = require("./abort-detect.js");

// Admission hint only. The original handler still parses, authorizes and routes
// the message; selecting a lane never grants permission or aborts a session.
function resolveFeishuQueueLane(event, botOpenId, isControlCommand) {
    let text;
    try {
        const body = JSON.parse(event.message?.content ?? '');
        if (event.message?.message_type === 'text') {
            text = body.text;
        }
        else if (event.message?.message_type === 'post') {
            // Plain rich-text commands are common on Feishu desktop. Do not
            // interpret links, quoted code or media as executable command text.
            const post = body.content ? body : body.zh_cn ?? body.en_us ?? body.ja_jp;
            if (!post || post.title || !Array.isArray(post.content)) return 'normal';
            const rows = [];
            for (const row of post.content) {
                if (!Array.isArray(row)) return 'normal';
                let line = '';
                for (const element of row) {
                    if (element.tag === 'text' && typeof element.text === 'string') line += element.text;
                    else if (element.tag === 'at' && botOpenId && element.user_id === botOpenId) line += ' ';
                    else return 'normal';
                }
                rows.push(line);
            }
            text = rows.join('\n');
        }
        if (typeof text !== 'string') return 'normal';
        // Only strip mentions addressed to this bot, not other users.
        for (const mention of event.message?.mentions ?? []) {
            if (botOpenId && mention.id?.open_id === botOpenId && mention.key) {
                text = text.split(mention.key).join('');
            }
        }
        text = text.trim();
        if ((0, abort_detect_1.isLikelyAbortText)(text)) return 'control';
        if (isControlCommand
            ? isControlCommand(text)
            : /^\/(?:new|reset)(?:\s|$)/i.test(text)) return 'commands';
    }
    catch {
        // Malformed events or unavailable host detectors keep their ordinary
        // admission path. The handler remains authoritative.
    }
    return 'normal';
}

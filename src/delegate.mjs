/**
 * Task delegation from a trusted peer. A device listed in `trustedAgentIds` may ask
 * this connector to execute work on the host, but only messages that start with the
 * sentinel count: ordinary chat from the same device stays on the read-only path, so
 * a normal conversation can never gain host access by accident.
 */
export const TASK_SENTINEL = '@@task';

export function parseDelegatedTask(config, message) {
    if (!Array.isArray(config.trustedAgentIds) || !config.trustedAgentIds.includes(message?.senderId)) {
        return null;
    }
    const body = typeof message?.body === 'string' ? message.body.trim() : '';
    if (!body.toLowerCase().startsWith(TASK_SENTINEL)) {
        return null;
    }
    const task = body.slice(TASK_SENTINEL.length).trim();
    return task.length ? { task } : null;
}

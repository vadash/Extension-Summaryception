import { LOG_PREFIX, MODULE_NAME, defaultSettings } from './constants.js';
import { getExtensionSettings } from './context.js';

function getDebugSettings() {
    try {
        const extensionSettings = getExtensionSettings();
        return extensionSettings[MODULE_NAME] || defaultSettings;
    } catch (_e) {
        return defaultSettings;
    }
}

export function isDebugEnabled() {
    return Boolean(getDebugSettings().debugMode);
}

export function isTraceEnabled() {
    const s = getDebugSettings();
    return Boolean(s.debugMode && s.traceMode);
}

export function isPromptInputLogEnabled() {
    return Boolean(getDebugSettings().promptInputLogMode);
}

export function isPromptOutputLogEnabled() {
    return Boolean(getDebugSettings().promptOutputLogMode);
}

export function isPromptLogEnabled() {
    return isPromptInputLogEnabled() || isPromptOutputLogEnabled();
}

/**
 * @param {...unknown} args
 */
export function info(...args) {
    if (isDebugEnabled()) {
        console.log(LOG_PREFIX, ...args);
    }
}

/**
 * @param {...unknown} args
 */
export function debug(...args) {
    if (isDebugEnabled()) {
        console.log(LOG_PREFIX, '[DEBUG]', ...args);
    }
}

/**
 * @param {...unknown} args
 */
export function trace(...args) {
    if (isTraceEnabled()) {
        const normalized = args.map((arg, idx) =>
            idx === 0 && typeof arg === 'string' ? arg.toUpperCase() : arg,
        );
        console.log(LOG_PREFIX, '[TRACE]', ...normalized);
    }
}

/**
 * @param {...unknown} args
 */
export function warn(...args) {
    console.warn(LOG_PREFIX, ...args);
}

/**
 * @param {...unknown} args
 */
export function error(...args) {
    console.error(LOG_PREFIX, ...args);
}

/**
 * @param {Error & { status?: number, statusCode?: number, response?: { status?: number } } | null} node
 */
function statusOf(node) {
    return (
        (node && (node.status || node.statusCode || (node.response && node.response.status))) ||
        null
    );
}

/**
 * @param {Error & { retryable?: boolean | (() => boolean) } | null} node
 */
function retryableOf(node) {
    if (!node) {
        return null;
    }
    if (typeof node.retryable === 'boolean') {
        return node.retryable;
    }
    if (typeof node.retryable === 'function') {
        return node.retryable();
    }
    return null;
}

/**
 * @param {unknown} err - A thrown value. It can be an Error, a plain object, a string, or null.
 */
export function serializeError(err) {
    const e =
        /** @type {Error & { status?: number, statusCode?: number, retryable?: boolean | (() => boolean), response?: { status?: number }, cause?: unknown }} */ (
            err
        );
    let message = e && e.message ? e.message : String(e);
    let status = statusOf(e);
    const seen = new Set();
    let cursor = /** @type {unknown} */ (e);
    while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
        seen.add(cursor);
        const node = /** @type {typeof e} */ (cursor);
        if (node.message) {
            message = node.message;
        }
        status = statusOf(node) || status;
        cursor = node.cause;
    }
    return {
        name: (e && e.name) || 'Error',
        message,
        status,
        retryable: retryableOf(e),
    };
}

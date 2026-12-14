/**
 * Summaryception Connection
 *
 * One seam for the active host connection and saved connection profiles:
 * error classification, response parsing, adapters, and request dispatch.
 */

import { generateRaw, getConnectionManagerRequestService } from '../foundation/context.js';
import { error as logError, serializeError, trace, warn } from '../foundation/logger.js';

/**
 * Error class for connection errors with explicit retryable flag.
 * The retry logic checks this to avoid burning through retries on errors that
 * will never succeed, such as missing config, auth failures, or deleted profiles.
 */
export class ConnectionError extends Error {
    /**
     * @param {string} message
     * @param {{ retryable?: boolean, status?: number | null }} [options]
     */
    constructor(message, { retryable = false, status = null } = {}) {
        super(message);
        this.name = 'ConnectionError';
        this.retryable = retryable;
        this.status = status;
    }
}

/**
 * Detect an authentication failure (401 status or auth-related message text).
 * @param {string} msg - The error message
 * @param {number | null} status - The extracted HTTP status, or null
 * @returns {boolean}
 */
function isAuthFailure(msg, status) {
    return status === 401 || msg.includes('401') || msg.toLowerCase().includes('unauthorized');
}

/**
 * Detect connection-level failures that a retry cannot fix. The route skips
 * its remaining retries and starts fallback.
 * @param {Error & { message?: string, name?: string }} error
 * @returns {boolean}
 */
export function isHardNetworkError(error) {
    const msg = (error?.message || '').toLowerCase();
    if (!msg) {
        return false;
    }
    return (
        msg.includes('failed to fetch') ||
        msg.includes('econnrefused') ||
        msg.includes('err_connection_refused') ||
        msg.includes('err_name_not_resolved') ||
        msg.includes('err_internet_disconnected')
    );
}

/**
 * Wrap a raw error into a ConnectionError with normalized fields.
 * An explicit message bypasses classification and is used verbatim.
 * @param {unknown} error - The raw error to wrap
 * @param {{ profileId?: string, retryable?: boolean | null, message?: string | null }} [options]
 * @param {string} [fallbackLabel] - Prefix for the classified message
 * @returns {ConnectionError}
 */
export function wrapConnectionError(
    error,
    { profileId, retryable = null, message = null } = {},
    fallbackLabel,
) {
    const { message: msg, status, retryable: rawRetryable } = serializeError(error);
    const retryableFlag =
        typeof retryable === 'boolean'
            ? retryable
            : typeof rawRetryable === 'boolean'
              ? rawRetryable
              : !isHardNetworkError(/** @type {Error} */ (error));

    if (message !== null) {
        return new ConnectionError(message, { retryable: retryableFlag, status });
    }

    if (isAuthFailure(msg, status)) {
        return new ConnectionError(
            `${fallbackLabel || 'Connection'} auth failed (401). This is likely the API key ` +
                'switching bug (ST Issue #5348). Update SillyTavern to staging (March 30, 2026+) ' +
                `to fix this. Original error: ${msg}`,
            { retryable: false, status: 401 },
        );
    }

    const lowerMsg = msg.toLowerCase();
    if (lowerMsg.includes('not found') && lowerMsg.includes('profile')) {
        return new ConnectionError(
            `${fallbackLabel || 'Connection'} "${profileId}" not found. It may have been deleted. ` +
                'Please re-select a profile in Summaryception settings.',
            { retryable: false, status: 404 },
        );
    }

    return new ConnectionError(`${fallbackLabel || 'Connection'} request failed: ${msg}`, {
        retryable: retryableFlag,
        status,
    });
}
/**
 * Extract text from common chat-completion response wrappers.
 * @param {unknown} responseObj
 * @returns {string|null}
 */
export function tryExtractChatContent(responseObj) {
    if (responseObj === null || responseObj === undefined || typeof responseObj !== 'object') {
        return null;
    }

    const obj = /** @type {{ content?: unknown, message?: unknown, choices?: unknown }} */ (
        responseObj
    );
    if (typeof obj.content === 'string') {
        return obj.content;
    }

    const messageContent = extractContentProperty(obj.message);
    if (messageContent !== null) {
        return messageContent;
    }

    if (!Array.isArray(obj.choices)) {
        return null;
    }

    const choice = /** @type {{ message?: unknown, delta?: unknown } | undefined} */ (
        obj.choices[0]
    );
    return extractContentProperty(choice?.message) ?? extractContentProperty(choice?.delta);
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function extractContentProperty(value) {
    if (!value || typeof value !== 'object') {
        return null;
    }
    const content = /** @type {{ content?: unknown }} */ (value).content;
    return typeof content === 'string' ? content : null;
}

/**
 * Default SillyTavern active connection adapter.
 * @type {ConnectionProvider}
 */
export const DefaultProvider = {
    // Cancellable is false because host generateRaw() takes no AbortSignal
    // parameter. Timeout and Stop can only abandon the orphaned HTTP request.
    // Forward the signal when SillyTavern's GenerateRawParams gains one.
    cancellable: false,
    async generate({ settings, systemPrompt, userPrompt, recall }) {
        return await sendViaDefault(
            systemPrompt,
            userPrompt,
            settings.summarizerResponseLength,
            recall,
        );
    },
};

/**
 * Uses ST's built-in generateRaw(), which routes through the active connection.
 * @param {string} systemPrompt
 * @param {string} userPrompt - The payload message
 * @param {number} responseLength
 * @param {string} [recall] - The recall message; appended as the last user turn
 * @returns {Promise<string>}
 */
export async function sendViaDefault(systemPrompt, userPrompt, responseLength, recall = '') {
    /** @type {GenerateRawOptions} */
    const options = {
        prompt: buildRequestMessages(userPrompt, recall),
        systemPrompt,
        trimNames: false,
    };

    if (responseLength && responseLength > 0) {
        options.responseLength = responseLength;
    }

    let result;

    try {
        result = await generateRaw(options);
    } catch (error) {
        if (error?.message?.includes('not available')) {
            throw wrapConnectionError(error, {
                retryable: false,
                message: 'generateRaw is not available in the current SillyTavern context.',
            });
        }
        throw error;
    }

    if (!result || typeof result !== 'string') {
        throw new ConnectionError('generateRaw returned an empty or invalid response.', {
            retryable: true,
        });
    }

    return result;
}

/**
 * The user turns of one request: the payload, then the recall message when the
 * call family carries one.
 * @param {string} userPrompt
 * @param {string} [recall]
 * @returns {Array<{ role: 'user', content: string }>}
 */
function buildRequestMessages(userPrompt, recall) {
    /** @type {Array<{ role: 'user', content: string }>} */
    const messages = [{ role: 'user', content: userPrompt }];
    if (recall) {
        messages.push({ role: 'user', content: recall });
    }
    return messages;
}

/**
 * SillyTavern Connection Profile adapter.
 * @type {ConnectionProvider}
 */
export const ProfileProvider = {
    cancellable: true,
    async generate({ settings, systemPrompt, userPrompt, recall, signal }) {
        return await sendViaProfile({
            profileId: settings.connectionProfileId,
            systemPrompt,
            userPrompt,
            recall,
            maxTokens: settings.summarizerResponseLength,
            signal,
        });
    },
};

/**
 * @typedef {object} ProfileRequestParams
 * @property {string} profileId - The connection profile identifier
 * @property {string} systemPrompt - The system prompt
 * @property {string} userPrompt - The payload message
 * @property {string} [recall] - The recall message; appended as the last user turn
 * @property {number} [maxTokens] - Max tokens for the response, or 0 to use the profile preset
 * @property {AbortSignal} [signal] - Optional request abort signal
 */

/**
 * Uses ST's ConnectionManagerRequestService to send a request via a saved profile.
 * @param {ProfileRequestParams} params
 * @returns {Promise<string>} The generated response content
 */
export async function sendViaProfile({
    profileId,
    systemPrompt,
    userPrompt,
    recall = '',
    maxTokens = 0,
    signal,
}) {
    if (!profileId) {
        throw new ConnectionError(
            'No Connection Profile selected. Please select one in Summaryception settings.',
            { retryable: false },
        );
    }

    const service = getProfileRequestService();

    try {
        /** @type {ConnectionProfileMessage[]} */
        const messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ];
        if (recall) {
            messages.push({ role: 'user', content: recall });
        }

        const tokenLimit = maxTokens && maxTokens > 0 ? maxTokens : undefined;
        // Host preset and instruct injection must stay off: the summarizer
        // prompts are self-contained.
        const raw = await service.sendRequest(profileId, messages, tokenLimit, {
            includePreset: false,
            includeInstruct: false,
            ...(signal ? { signal } : {}),
        });

        trace('[Connection] Profile sendRequest returned:', typeof raw, raw);

        const result = parseProfileResponse(raw);

        if (!result || !result.trim()) {
            throw new ConnectionError('Connection Profile returned an empty response.', {
                retryable: true,
            });
        }

        return result;
    } catch (error) {
        handleProfileRequestError({ error, profileId });
    }
}

/**
 * @returns {ConnectionManagerRequestService}
 */
function getProfileRequestService() {
    const service = getConnectionManagerRequestService();

    if (!service) {
        throw new ConnectionError(
            'ConnectionManagerRequestService is not available. ' +
                'Your SillyTavern version may be too old. Requires ST with PR #3603 (March 2025+).',
            { retryable: false },
        );
    }

    if (typeof service.sendRequest !== 'function') {
        throw new ConnectionError(
            'ConnectionManagerRequestService.sendRequest() is not available. ' +
                'Please update SillyTavern to the latest staging version.',
            { retryable: false },
        );
    }

    return service;
}

/**
 * @param {ConnectionProfileResponse} obj
 * @returns {string|null} The data string, or null if absent
 */
function extractDataField(obj) {
    if (obj.data === null || obj.data === undefined) {
        return null;
    }
    if (typeof obj.data === 'string') {
        return obj.data;
    }
    const serialized = JSON.stringify(obj.data);
    return typeof serialized === 'string' ? serialized : null;
}

/**
 * Parse the various possible return types from ConnectionManagerRequestService.sendRequest.
 * @param {unknown} raw - The raw response from sendRequest
 * @returns {string} The extracted content string
 * @throws {ConnectionError} If the response type is unexpected or invalid
 */
function parseProfileResponse(raw) {
    if (typeof raw === 'string') {
        return raw;
    }

    if (raw === null || raw === undefined || typeof raw !== 'object') {
        throw new ConnectionError('Connection Profile returned an empty or invalid response.', {
            retryable: true,
        });
    }

    const obj = /** @type {ConnectionProfileResponse} */ (raw);

    const chatContent = tryExtractChatContent(obj);
    if (chatContent !== null) {
        return chatContent;
    }

    const dataContent = extractDataField(obj);
    if (dataContent) {
        return dataContent;
    }

    if (raw !== null && raw !== undefined && typeof raw === 'object') {
        const str = JSON.stringify(raw);
        warn('[Connection] Unexpected return type from sendRequest:', str.substring(0, 500));
        throw new ConnectionError(
            `Connection Profile returned unexpected type: ${typeof raw}. ` +
                `Preview: ${str.substring(0, 200)}. ` +
                'Please report this on the Summaryception GitHub.',
            { retryable: false },
        );
    }

    throw new ConnectionError('Connection Profile returned an empty or invalid response.', {
        retryable: true,
    });
}

/**
 * @param {object} params
 * @param {unknown} params.error - The original error
 * @param {string} params.profileId - The profile ID
 * @returns {never} Always throws
 */
function handleProfileRequestError({ error, profileId }) {
    if (error instanceof ConnectionError) {
        throw error;
    }

    throw wrapConnectionError(error, { profileId }, 'Connection Profile');
}

/**
 * Registered connection providers keyed by settings.connectionSource.
 * Each adapter declares a `cancellable` capability: whether it forwards an
 * AbortSignal so timeouts/Stop genuinely cancel the in-flight request.
 * @type {Readonly<Record<string, ConnectionProvider>>}
 */
export const providers = Object.freeze({
    default: DefaultProvider,
    profile: ProfileProvider,
});

/**
 * @typedef {object} SummarizerProviderRequest
 * @property {ExtensionSettings} settings - The resolved route connection settings
 * @property {string} systemPrompt - The static system message
 * @property {string} userPrompt - The payload message
 * @property {string} [recall] - The recall message closing the request; absent keeps two messages
 * @property {AbortSignal} [signal] - Optional request abort signal
 */

/**
 * Send a summarization request over the given resolved connection route.
 * @param {SummarizerProviderRequest} request
 * @returns {Promise<string>} The generated response text
 * @throws {ConnectionError|Error} If the request fails
 */
export async function sendSummarizerRequest({
    settings,
    systemPrompt,
    userPrompt,
    recall,
    signal,
}) {
    const provider = getConnectionProvider(settings.connectionSource);
    return await provider.generate({
        settings,
        systemPrompt,
        userPrompt,
        recall,
        signal,
    });
}

/**
 * The capability comes from the adapter registry; an unknown source counts
 * as uncancellable.
 * @param {ExtensionSettings} effectiveSettings - Route-resolved connection settings
 * @returns {boolean}
 */
export function isCancellableConnection(effectiveSettings) {
    return providers[effectiveSettings?.connectionSource]?.cancellable === true;
}

/**
 * Populate a <select> element with connection profiles using ST's built-in handler.
 * @param {HTMLSelectElement} selectElement - The dropdown to populate
 * @param {string} currentValue - The currently selected profile ID
 * @returns {boolean} Whether population succeeded
 */
export function populateProfileDropdown(
    /** @type {HTMLSelectElement} */ selectElement,
    currentValue,
) {
    try {
        const service = getConnectionManagerRequestService();

        if (service && typeof service.handleDropdown === 'function') {
            service.handleDropdown(selectElement);
            if (currentValue) {
                selectElement.value = currentValue;
            }
            return true;
        }

        warn('[Connection] handleDropdown not available.');
        return false;
    } catch (error) {
        logError('[Connection] Error populating profile dropdown:', error);
        return false;
    }
}

/**
 * @param {string} [source]
 * @returns {ConnectionProvider}
 */
function getConnectionProvider(source = 'default') {
    return providers[source || 'default'] || providers.default;
}

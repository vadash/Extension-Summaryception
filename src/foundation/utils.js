/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function coerceFiniteNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clampInteger(value, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return min;
    }
    return Math.min(max, Math.max(min, Math.round(number)));
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} step
 * @returns {number}
 */
export function clampToStep(value, min, max, step) {
    const clamped = clampInteger(value, min, max);
    return Math.min(max, Math.max(min, Math.round(clamped / step) * step));
}

/**
 * @param {unknown} value
 * @param {object} options
 * @param {number} options.fallback Value used when input is not a finite number.
 * @param {number} [options.min] Lower bound (defaults to -Infinity).
 * @param {number} [options.max] Upper bound (defaults to Infinity).
 * @param {boolean} [options.round] Round to the nearest integer before clamping.
 * @returns {number}
 */
export function clampNumericSetting(
    value,
    { fallback, min = -Infinity, max = Infinity, round = false },
) {
    let number = coerceFiniteNumber(value, fallback);
    if (round) {
        number = Math.round(number);
    }
    return Math.min(max, Math.max(min, number));
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Normalize a stable message ID array.
 * @param {unknown} values
 * @returns {string[]}
 */
export function normalizeStringArray(values) {
    if (!Array.isArray(values)) {
        return [];
    }
    const result = [];
    const seen = new Set();
    for (const value of values) {
        if (typeof value !== 'string') {
            continue;
        }
        const id = value.trim();
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        result.push(id);
    }
    return result;
}

/**
 * @template {unknown[]} Args
 * @param {(...args: Args) => Promise<void>} task - Work coalesced while a run is pending.
 * @returns {(...args: Args) => Promise<void>} One drain shared by overlapping callers.
 */
export function createSerializedTask(task) {
    let pending = null;
    let queued = false;
    let latestArgs;
    return (...args) => {
        latestArgs = args;
        queued = true;
        if (!pending) {
            pending = Promise.resolve()
                .then(async () => {
                    do {
                        queued = false;
                        await task(...latestArgs);
                    } while (queued);
                })
                .finally(() => {
                    pending = null;
                });
        }
        return pending;
    };
}

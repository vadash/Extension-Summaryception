/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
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
 */
export function clampToStep(value, min, max, step) {
    const clamped = clampInteger(value, min, max);
    return Math.min(max, Math.max(min, Math.round(clamped / step) * step));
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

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

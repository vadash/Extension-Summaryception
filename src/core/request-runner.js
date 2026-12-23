import { LOG_PREFIX, NOTIFY_EVENTS } from '../foundation/constants.js';
import {
    debug,
    error as logError,
    info,
    isPromptInputLogEnabled,
    isPromptLogEnabled,
    isPromptOutputLogEnabled,
    isTraceEnabled,
    serializeError,
    trace,
    warn,
} from '../foundation/logger.js';
import {
    RETRY_CONFIG,
    ROUTE_CYCLE_FAILURE_BUDGET,
    isRetryableError,
    parseRetryAfter,
    sleepOrAbort,
} from '../foundation/retry.js';
import { appendRecallFeedback, replaceRecallNarrativeCap } from '../foundation/prompt-parts.js';
import { silentAdapter } from './notify.js';
import {
    ConnectionError,
    isCancellableConnection,
    isHardNetworkError,
    sendSummarizerRequest,
} from './connection.js';
import { processSummarizerResponse } from './summarizer-output.js';
import { countTextTokens, formatTokenCount } from './token-count.js';
import {
    buildLayer0RetryTighteningLine,
    resolveL0RetryBaseCap,
    resolveLayer0RetryCap,
} from './repair-diagnostics.js';

/**
 * One attempt's settled outcome. `rejected` drops the repair payloads, which
 * only the per-attempt transaction log and the repair switch read.
 *
 * @typedef {object} AttemptResult
 * @property {'completed' | 'aborted' | 'hard-failover' | 'failed' | 'rejected' | 'guard-stopped'} status - Settled outcome kind.
 * @property {string} [text] - `completed`: the accepted summary text; `rejected`: the cleaned LLM output for the transaction log.
 * @property {Error} [error] - The attempt's error; absent on `completed`.
 * @property {boolean} [retryable] - `failed` only.
 * @property {string} [reason] - `rejected` only: the Output Hygiene rejection status.
 * @property {string} [repairFeedback] - `rejected` only: feedback for the repair prompt.
 * @property {string} [oversizedNarrative] - Only an over-budget draft should tighten the next sentence cap.
 * @property {boolean} [refusal] - `rejected` only: true when the Refusal Guard classified the output as a refusal.
 */

/**
 * A hop whose retry budget ran out or whose connection failed hard: the walk
 * moves to the next route, carrying what the cycle verdict needs.
 *
 * @typedef {object} HopAdvance
 * @property {true} advance - Marks the settlement as an advance signal.
 * @property {'hard-failover' | 'refusal-failover' | 'primary-probe-failed' | 'retries-exhausted'} reason - The `getRetryStopReason` verdict that ended the hop.
 * @property {Error} error - The terminal attempt's error.
 * @property {number} attempts - Attempts started in this hop.
 */

/** When a fallback route exists, allow at most one primary retry after a refusal before failing over. */
const REFUSAL_PRIMARY_MAX_RETRIES = 1;

/**
 * Retryable exhaustion is the only advance reason that marks the health
 * bucket: the primary route used its whole budget, so the next call probes it
 * once. A hard failover leaves the bucket alone.
 * @param {HopAdvance['reason']} reason
 */
function isRetryBudgetExhaustion(reason) {
    return reason === 'retries-exhausted' || reason === 'primary-probe-failed';
}

function logPrimaryProbe(healthBucket, maxRetries) {
    if (maxRetries !== 0) {
        return;
    }

    debug(
        `Primary summarizer previously exhausted retries for ${healthBucket}; ` +
            'probing once before fallback.',
    );
}

/**
 * @param {HopAdvance} lastAdvance - The primary hop's advance signal
 * @param {ExtensionSettings} connection - The fallback route's connection
 */
function logFallbackRoute(lastAdvance, connection) {
    const reasonText =
        lastAdvance.reason === 'hard-failover'
            ? ' (hard network failure)'
            : lastAdvance.reason === 'refusal-failover'
              ? ' after repeated refusals'
              : ' after retryable errors';
    info(
        `Primary summarizer failed${reasonText}; trying fallback (${connection.connectionSource}).`,
    );
}

/**
 * Run summarizer provider requests with retry and fallback routing.
 */
export class RequestRunner {
    constructor() {
        this.primaryRetryExhaustedBuckets = new Set();
    }

    /**
     * Walk one summarizer call to its Run Outcome: route cycles times attempt
     * retries. The walk owns the route-cycle failure budget, health-bucket
     * probing, hop failover, the repair switch, retry and cycle waits, and the
     * verdicts; transport and the Usage Ledger enter as injected adapters.
     * @param {object} p
     * @param {string} p.prompt - Fully substituted payload message
     * @param {string} p.recall - The recall message closing the request
     * @param {string} p.repairRecall - The repair attempt's recall message
     * @param {AbortSignal} p.signal - Abort signal
     * @param {import('./call-profile.js').CallProfile} p.profile - Call profile resolved at dispatch
     * @param {import('./notify.js').NotifyAdapter} [p.notify] - Notify adapter for mid-run notices; defaults to the silent adapter
     * @param {import('./summarizer-usage.js').UsageLedger} p.usage - Usage Ledger this call records token usage into
     * @returns {Promise<import('./summarizer-engine.js').RunOutcome>} Structured outcome; `completed` carries the summary text and the resolved profile.
     */
    async run({ prompt, recall, repairRecall, signal, profile, notify = silentAdapter, usage }) {
        const { healthBucket, routes } = profile.policy;
        let routeCycleFailures = 0;

        while (true) {
            if (signal.aborted) {
                return abortRun(notify);
            }

            /** @type {HopAdvance | null} */
            let lastAdvance = null;
            let attempts = 0;

            for (let index = 0; index < routes.length; index++) {
                const route = routes[index];
                let routeLabel;
                let maxRetries;

                if (index === 0) {
                    const probe =
                        routes.length > 1 && this.primaryRetryExhaustedBuckets.has(healthBucket);
                    routeLabel = 'primary';
                    maxRetries = probe ? 0 : RETRY_CONFIG.maxRetries;
                    logPrimaryProbe(healthBucket, maxRetries);
                } else {
                    logFallbackRoute(/** @type {HopAdvance} */ (lastAdvance), route.connection);
                    routeLabel = 'fallback';
                    maxRetries = RETRY_CONFIG.maxRetries;
                }

                const settled = await runHop({
                    prompt,
                    recall,
                    repairRecall,
                    signal,
                    profile,
                    notify,
                    usage,
                    route,
                    routeLabel,
                    maxRetries,
                    hasFallback: index < routes.length - 1,
                    priorAttempts: attempts,
                });

                if (!('advance' in settled)) {
                    if (settled.status === 'completed' && index === 0) {
                        this.primaryRetryExhaustedBuckets.delete(healthBucket);
                    }
                    return settled;
                }

                lastAdvance = settled;
                attempts += settled.attempts;
                if (index === 0 && isRetryBudgetExhaustion(settled.reason)) {
                    this.primaryRetryExhaustedBuckets.add(healthBucket);
                }
            }

            // resolveCallProfile always yields at least one route, so the loop set lastAdvance.
            const last = /** @type {HopAdvance} */ (lastAdvance);

            if (routes.length === 1) {
                this.primaryRetryExhaustedBuckets.delete(healthBucket);
                return failSummarization(
                    last.error,
                    { retriesExhausted: isRetryBudgetExhaustion(last.reason), attempts },
                    notify,
                );
            }

            await notifyRouteCycleFailedAndWait({ healthBucket, signal, notify });
            this.primaryRetryExhaustedBuckets.delete(healthBucket);
            routeCycleFailures += 1;
            if (routeCycleFailures >= ROUTE_CYCLE_FAILURE_BUDGET) {
                return failSummarization(last.error, { attempts }, notify);
            }
        }
    }
}

/**
 * Run one connection route's attempts with the repair switch and retry waits
 * until an attempt settles terminally or the retry budget runs out. The
 * repair switch is per hop: a fallback hop starts back on the base prompt.
 * @param {object} p
 * @param {string} p.prompt - Fully substituted payload message
 * @param {string} p.recall - The recall message closing the request
 * @param {string} p.repairRecall - The repair attempt's recall message
 * @param {AbortSignal} p.signal - Abort signal
 * @param {import('./call-profile.js').CallProfile} p.profile - Call profile resolved at dispatch
 * @param {import('./notify.js').NotifyAdapter} p.notify - Notify adapter for mid-run notices
 * @param {import('./summarizer-usage.js').UsageLedger} p.usage - Usage Ledger this hop records token usage into
 * @param {import('./call-profile.js').CallProfileRoute} p.route - Resolved connection and timeout for this hop
 * @param {string} p.routeLabel - Route label for structured logs
 * @param {number} p.maxRetries - Retry budget for this hop
 * @param {boolean} p.hasFallback - Whether another route follows this hop
 * @param {number} p.priorAttempts - Attempts already spent in earlier hops
 * @returns {Promise<import('./summarizer-engine.js').RunOutcome | HopAdvance>}
 */
async function runHop({
    prompt,
    recall,
    repairRecall,
    signal,
    profile,
    notify,
    usage,
    route,
    routeLabel,
    maxRetries,
    hasFallback,
    priorAttempts,
}) {
    /** @type {Error} */
    let lastError = new Error('no error');
    let attempts = 0;
    const repair = { useRepairRecall: false, repairFeedback: '', rejectedDraft: '' };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (signal.aborted) {
            return abortRun(notify);
        }
        attempts++;
        logAttemptStart(routeLabel, attempt, maxRetries);

        const attemptResult = await executeAttempt({
            prompt,
            recall: buildAttemptRecall({ attempt, profile, ...repair, repairRecall, recall }),
            signal,
            attempt,
            profile,
            connection: route.connection,
            timeoutMs: route.timeoutMs,
            routeLabel,
            notify,
            usage,
        });

        const outcome = settleHopOutcome(attemptResult, profile, notify);
        if (outcome) {
            return outcome;
        }

        lastError = /** @type {Error} */ (attemptResult.error);
        const stopReason = getRetryStopReason(attemptResult, attempt, maxRetries, hasFallback);
        const settled = settleHopStop({
            stopReason,
            lastError,
            attempts,
            priorAttempts,
            maxRetries,
            notify,
        });
        if (settled) {
            return settled;
        }

        updateHopRepairState(repair, attemptResult, attempt, maxRetries);
        await waitForRetryIfNeeded({
            attemptResult,
            lastError,
            attempt,
            signal,
            maxRetries,
            notify,
        });
    }

    return { advance: true, reason: 'retries-exhausted', error: lastError, attempts };
}

function logAttemptStart(routeLabel, attempt, maxRetries) {
    trace(`  ${routeLabel} attempt ${attempt} starting...`);
    if (attempt > 0) {
        debug(`${routeLabel} retry attempt ${attempt}/${maxRetries}`);
    }
}

/**
 * @param {{ useRepairRecall: boolean, repairFeedback: string, rejectedDraft: string }} repair
 * @param {AttemptResult} attemptResult
 * @param {number} attempt
 * @param {number} maxRetries
 */
function updateHopRepairState(repair, attemptResult, attempt, maxRetries) {
    if (shouldSwitchToRepairRecall({ attemptResult, attempt, maxRetries })) {
        repair.rejectedDraft = attemptResult.oversizedNarrative || '';
        repair.useRepairRecall = true;
        repair.repairFeedback = attemptResult.repairFeedback || '';
    }
}

/**
 * Map a completed or aborted attempt onto the final run outcome.
 * @param {AttemptResult} attemptResult - Settled attempt.
 * @param {import('./call-profile.js').CallProfile} profile - Frozen call profile.
 * @param {import('./notify.js').NotifyAdapter} notify - Notify adapter threaded from the walk.
 * @returns {import('./summarizer-engine.js').RunOutcome | null} Outcome, or null when the hop must retry or advance.
 */
function settleHopOutcome(attemptResult, profile, notify) {
    if (attemptResult.status === 'completed') {
        return {
            status: /** @type {'completed'} */ ('completed'),
            text: /** @type {string} */ (attemptResult.text),
            profile,
        };
    }
    if (attemptResult.status === 'aborted') {
        return abortRun(notify);
    }
    return null;
}

/**
 * Map a terminal retry-stop reason onto the hop settlement.
 * @param {object} p
 * @param {string} p.stopReason - Verdict from getRetryStopReason; '' means retry.
 * @param {Error} p.lastError - The terminal attempt's error.
 * @param {number} p.attempts - Attempts started in this hop.
 * @param {number} p.priorAttempts - Attempts already spent in earlier hops.
 * @param {number} p.maxRetries - Retry budget for this hop.
 * @param {import('./notify.js').NotifyAdapter} p.notify - Notify adapter threaded from the walk.
 * @returns {import('./summarizer-engine.js').RunOutcome | HopAdvance | null} Settlement, or null to retry.
 */
function settleHopStop({ stopReason, lastError, attempts, priorAttempts, maxRetries, notify }) {
    if (!stopReason) {
        return null;
    }
    if (stopReason === 'hard-failover') {
        trace('  HARD NETWORK FAILURE, SKIPPING RETRIES FOR THIS ROUTE');
    } else if (stopReason === 'refusal-failover') {
        debug('Repeated refusal on primary route; failing over to fallback.');
    } else if (stopReason === 'non-retryable') {
        trace('  ERROR IS NON-RETRYABLE, BREAKING');
        return failSummarization(
            lastError,
            { retriesExhausted: false, attempts: priorAttempts + attempts },
            notify,
        );
    } else {
        trace('  MAX RETRIES EXHAUSTED');
        if (stopReason === 'primary-probe-failed') {
            debug('Primary probe failed; trying fallback without additional retries.');
        } else {
            logError(`All ${maxRetries} retries exhausted.`);
        }
    }
    return {
        advance: true,
        reason: /** @type {HopAdvance['reason']} */ (stopReason),
        error: lastError,
        attempts,
    };
}

/**
 * Build the recall message for one attempt: the repair copy with feedback
 * appended once the hop switched, else the base recall untouched.
 * @param {object} p
 * @param {number} p.attempt - Zero-based attempt index.
 * @param {import('./call-profile.js').CallProfile} p.profile - Frozen call profile.
 * @param {string} p.rejectedDraft - Prior cleaned rejected output.
 * @param {string} p.repairFeedback - Feedback from the last rejection.
 * @param {boolean} p.useRepairRecall - Whether the hop switched to repair recall.
 * @param {string} p.repairRecall - The repair recall message.
 * @param {string} p.recall - The base recall message.
 * @returns {string} Recall message for this attempt.
 */
function buildAttemptRecall({
    attempt,
    profile,
    rejectedDraft,
    repairFeedback,
    useRepairRecall,
    repairRecall,
    recall,
}) {
    if (!useRepairRecall) {
        return recall;
    }
    const baseCap = resolveL0RetryBaseCap(profile);
    const tightening = String(
        buildLayer0RetryTighteningLine({
            attempt,
            baseCap,
            rejectedDraft,
        }) ?? '',
    );
    const updatedRecall =
        tightening && typeof baseCap === 'number' && Number.isFinite(baseCap)
            ? replaceRecallNarrativeCap(repairRecall, resolveLayer0RetryCap(baseCap, attempt))
            : repairRecall;
    const feedback = [String(repairFeedback ?? ''), tightening]
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n');
    return appendRecallFeedback(updatedRecall, feedback);
}

/**
 * Cycle-level policy: both hops of the Narrative Chain failed, so notify,
 * wait the cycle backoff, and let the walk restart from primary.
 * @param {object} p
 * @param {string} p.healthBucket - Health bucket the cycle exhausted.
 * @param {AbortSignal} p.signal - Signal that cuts the wait short.
 * @param {import('./notify.js').NotifyAdapter} p.notify - Notify adapter threaded from the walk.
 */
async function notifyRouteCycleFailedAndWait({ healthBucket, signal, notify }) {
    const delay = computeRetryDelay(new Error('Both routes failed'), ROUTE_CYCLE_RETRY_ATTEMPT);
    const delaySec = (delay / 1000).toFixed(1);
    info(
        `Both primary and fallback exhausted for ${healthBucket}; ` +
            `resetting health state and retrying primary in ${delaySec}s.`,
    );
    notify.transient({
        kind: NOTIFY_EVENTS.ROUTE_CYCLE_WAIT,
        delayMs: delay,
    });
    await sleepOrAbort(delay, signal);
}

/**
 * Stopping a run is not a failure. Entry renders the notice from this
 * structured event.
 * @param {import('./notify.js').NotifyAdapter} notify - Notify adapter threaded from the call walk
 * @returns {import('./summarizer-engine.js').RunOutcome} The aborted outcome
 */
function abortRun(notify) {
    debug('Summarization aborted by user.');
    notify.transient({ kind: NOTIFY_EVENTS.RUN_ABORTED });
    return { status: /** @type {'aborted'} */ ('aborted') };
}

/**
 * @typedef {Error & {
 *   status?: number,
 *   response?: { status?: number },
 *   easyContextGuard?: boolean,
 * }} SummarizerFailureError
 */

/**
 * The guard-block branch emits no event because the attempt layer already
 * emitted the guard event.
 * @param {SummarizerFailureError} lastError
 * @param {{ retriesExhausted?: boolean, attempts?: number }} [options]
 * @param {import('./notify.js').NotifyAdapter} notify - Notify adapter threaded from the call walk
 * @returns {import('./summarizer-engine.js').RunOutcome} The blocked or failed outcome
 */
function failSummarization(
    lastError,
    { retriesExhausted = true, attempts = 0 } = {},
    notify = silentAdapter,
) {
    if (lastError?.easyContextGuard) {
        logError('Summarization blocked by Easy context guard:', lastError);
        trace('<<< EXITING callSummarizer WITH EASY CONTEXT GUARD');
        return { status: /** @type {'blocked'} */ ('blocked') };
    }

    const status = lastError?.status || lastError?.response?.status || '';
    const retryText = retriesExhausted ? ` after ${attempts} attempts` : '';
    logError(`Summarization failed${retryText}:`, lastError);
    notify.transient({
        kind: NOTIFY_EVENTS.RUN_FAILED,
        retriesExhausted,
        attempts,
        status: status || null,
    });
    trace('<<< EXITING callSummarizer WITH FAILURE');
    return { status: /** @type {'failed'} */ ('failed'), attempts };
}

/**
 * Run one attempt end to end and record its per-attempt transaction log.
 * Guard, trace, cancellable send, and result processing live here; provider
 * throws are classified onto the attempt vocabulary, so this never throws.
 * @param {object} p
 * @param {string} p.prompt - Fully substituted user prompt for this attempt.
 * @param {string} p.recall - The recall message closing the request.
 * @param {AbortSignal} p.signal - Abort signal for the request.
 * @param {number} p.attempt - Zero-based attempt index.
 * @param {import('./call-profile.js').CallProfile} p.profile - Call profile resolved at dispatch.
 * @param {ExtensionSettings} p.connection - Resolved connection settings for this route.
 * @param {number} p.timeoutMs - Attempt timeout in milliseconds.
 * @param {string} p.routeLabel - Route label for structured logs.
 * @param {import('./notify.js').NotifyAdapter} p.notify - Notify adapter for mid-run notices.
 * @param {import('./summarizer-usage.js').UsageLedger} p.usage - Usage Ledger this attempt records token usage into.
 * @returns {Promise<AttemptResult>}
 */
async function executeAttempt({
    prompt,
    recall,
    signal,
    attempt,
    profile,
    connection,
    timeoutMs,
    routeLabel,
    notify,
    usage,
}) {
    const startedAt = Date.now();
    const logState = createAttemptLogState();
    /** @type {AttemptResult} */
    let attemptResult;
    try {
        const guardFailure = await getEasyContextGuardFailure(profile, prompt, notify);
        attemptResult =
            guardFailure ??
            (await sendAttempt({
                prompt,
                recall,
                signal,
                profile,
                connection,
                timeoutMs,
                notify,
                usage,
            }));
        updateAttemptLogState(logState, attemptResult);
    } catch (err) {
        attemptResult = classifyAttemptError(err, signal);
        updateAttemptLogState(logState, attemptResult);
    } finally {
        logLlmAttemptTransaction({
            label: profile.policy.label,
            routeLabel,
            attempt,
            status: logState.status,
            durationMs: Date.now() - startedAt,
            systemPrompt: profile.policy.systemPrompt,
            prompt,
            recall,
            cleanedResult: logState.cleanedResult,
            error: logState.error,
        });
    }
    return attemptResult;
}

/**
 * Send one request and map the response onto the attempt vocabulary.
 * @param {object} p
 * @param {string} p.prompt - Fully substituted user prompt for this attempt.
 * @param {string} p.recall - The recall message closing the request.
 * @param {AbortSignal} p.signal - Abort signal for the request.
 * @param {import('./call-profile.js').CallProfile} p.profile - Call profile resolved at dispatch.
 * @param {ExtensionSettings} p.connection - Resolved connection settings for this route.
 * @param {number} p.timeoutMs - Attempt timeout in milliseconds.
 * @param {import('./notify.js').NotifyAdapter} p.notify - Notify adapter for mid-run notices.
 * @param {import('./summarizer-usage.js').UsageLedger} p.usage - Usage Ledger this attempt records token usage into.
 * @returns {Promise<AttemptResult>}
 */
async function sendAttempt({
    prompt,
    recall,
    signal,
    profile,
    connection,
    timeoutMs,
    notify,
    usage,
}) {
    const systemPrompt = profile.policy.systemPrompt;
    if (isTraceEnabled()) {
        const promptTokens = await countTextTokens(`${prompt}\n\n${recall}`);
        trace('  About to call sendSummarizerRequest with:', {
            connectionSource: connection.connectionSource,
            summarizerSystemPrompt: systemPrompt?.substring(0, 50),
            promptTokens: formatTokenCount(promptTokens),
        });
    }

    const abortContext = createAttemptAbortContext(
        signal,
        timeoutMs,
        isCancellableConnection(connection),
    );
    /** @type {string} */
    let rawResult;
    try {
        rawResult = await Promise.race([
            sendSummarizerRequest({
                settings: connection,
                systemPrompt,
                userPrompt: prompt,
                recall,
                signal: abortContext.signal,
            }),
            abortContext.promise,
        ]);
    } finally {
        abortContext.cleanup();
    }
    trace('  sendSummarizerRequest returned:', rawResult?.substring?.(0, 50));

    const processed = await processSummarizerResponse(rawResult, profile, notify);
    if (processed.status === 'success') {
        await usage.record({
            systemPrompt: profile.policy.systemPrompt,
            prompt,
            recall,
            summary: processed.text,
            profile,
        });
        trace('<<< EXITING callSummarizer WITH SUCCESS');
        return { status: 'completed', text: processed.text };
    }
    logProcessedAttemptFailure(processed.status);
    return {
        status: 'rejected',
        reason: processed.status,
        text: processed.text,
        repairFeedback: processed.repairFeedback,
        oversizedNarrative: processed.oversizedNarrative,
        refusal: Boolean(processed.refusal),
        error: processed.error,
    };
}

/**
 * Block a prompt over the Easy context cap before any request: warn, notify,
 * and settle the attempt as `guard-stopped`.
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 * @param {string} prompt - Fully substituted user prompt
 * @param {import('./notify.js').NotifyAdapter} notify - Notify adapter for the guard notice
 * @returns {Promise<AttemptResult | null>} `guard-stopped` when the guard blocks, else null
 */
async function getEasyContextGuardFailure(profile, prompt, notify) {
    const limit = profile.policy.easyContextLimit;
    if (limit === null) {
        return null;
    }

    const requestText = `${profile.policy.systemPrompt || ''}\n\n${prompt || ''}`;
    const tokens = await countTextTokens(requestText);
    if (tokens.count <= limit) {
        return null;
    }

    const message = `Easy context cap exceeded (${profile.policy.label}: ${tokens.count} > ${limit} tokens)`;
    const guardError = /** @type {ConnectionError & { easyContextGuard?: boolean }} */ (
        new ConnectionError(message, { retryable: false })
    );
    guardError.easyContextGuard = true;
    warn(message);
    notify.transient({
        kind: NOTIFY_EVENTS.EASY_GUARD_BLOCKED,
        label: profile.policy.label,
        tokens: tokens.count,
        estimated: tokens.estimated,
        limit,
    });
    return { status: 'guard-stopped', error: guardError };
}

function logProcessedAttemptFailure(status) {
    if (status === 'empty') {
        debug('Empty response from LLM, treating as retryable');
    } else if (status === 'integrity-rejected') {
        debug('Summarizer output failed integrity validation, treating as retryable');
    } else if (status === 'size-rejected') {
        debug('Summarizer output failed size validation, treating as retryable');
    }
}

/**
 * @param {unknown} err - Provider error thrown by the send.
 * @param {AbortSignal} signal - Request signal; an aborted signal wins.
 * @returns {AttemptResult} Classified attempt outcome.
 */
function classifyAttemptError(err, signal) {
    const error =
        /** @type {Error & { retryable?: boolean, message?: string, status?: number, response?: { status?: number } }} */ (
            err
        );
    trace('  Caught error on attempt:', serializeError(error));

    const retryStatus = classifyAttemptRetryStatus(error, signal.aborted);
    if (retryStatus.aborted) {
        return { status: 'aborted', error };
    }

    if (retryStatus.hardFailover) {
        info('Hard network failure detected; skipping retries for this route.', error.message);
        return { status: 'hard-failover', error };
    }

    if (!retryStatus.shouldRetry) {
        logError('Non-retryable error:', error);
    }

    return { status: 'failed', retryable: retryStatus.shouldRetry, error };
}

/**
 * Build an attempt-local abort context that closes the provider request on user abort or timeout.
 * @param {AbortSignal} userSignal
 * @param {number} timeoutMs
 * @param {boolean} timeoutRetryable - Whether a fired timeout may be retried; false on
 *   uncancellable routes so the runner fails/fails-over instead of stacking orphaned requests.
 */
function createAttemptAbortContext(userSignal, timeoutMs, timeoutRetryable) {
    const controller = new AbortController();
    let timer;
    let abortUserRequest = () => {};

    /** @type {Promise<never>} */
    const promise = new Promise((_, reject) => {
        const rejectAsUserAbort = () => {
            clearTimeout(timer);
            controller.abort(new Error('Aborted by user'));
            reject(new Error('Aborted by user'));
        };

        abortUserRequest = rejectAsUserAbort;

        if (userSignal.aborted) {
            rejectAsUserAbort();
            return;
        }

        timer = setTimeout(() => {
            const error = new ConnectionError(`Request timed out after ${timeoutMs / 1000}s`, {
                retryable: timeoutRetryable,
            });
            reject(error);
            controller.abort(error);
        }, timeoutMs);

        userSignal.addEventListener('abort', rejectAsUserAbort, { once: true });
    });

    return {
        signal: controller.signal,
        promise,
        cleanup: () => {
            clearTimeout(timer);
            userSignal.removeEventListener('abort', abortUserRequest);
        },
    };
}

const ROUTE_CYCLE_RETRY_ATTEMPT = RETRY_CONFIG.maxRetries;

/**
 * Compute the retry delay for a given attempt, honoring Retry-After headers.
 * @param {Error|object} err - The error from the failed attempt
 * @param {number} attempt - Zero-based attempt index
 */
function computeRetryDelay(err, attempt) {
    const retryAfterMs = parseRetryAfter(err);
    if (retryAfterMs) {
        return Math.min(retryAfterMs, RETRY_CONFIG.maxDelay);
    }
    const exponentialDelay =
        RETRY_CONFIG.baseDelay * Math.pow(RETRY_CONFIG.backoffMultiplier, attempt);
    const jitter = Math.random() * RETRY_CONFIG.baseDelay;
    return Math.min(exponentialDelay + jitter, RETRY_CONFIG.maxDelay);
}

/**
 * Skip exponential backoff on output-hygiene rejections; wait normally on
 * provider errors and empty responses.
 * @param {object} p
 * @param {AttemptResult} p.attemptResult
 * @param {Error & { status?: number, response?: { status?: number } }} p.lastError
 * @param {number} p.attempt
 * @param {AbortSignal} p.signal
 * @param {number} p.maxRetries
 * @param {import('./notify.js').NotifyAdapter} p.notify
 */
async function waitForRetryIfNeeded({
    attemptResult,
    lastError,
    attempt,
    signal,
    maxRetries,
    notify,
}) {
    if (shouldSkipRetryBackoff(attemptResult)) {
        warn(
            `Attempt ${attempt + 1} output rejected (${attemptResult.reason || 'invalid'}). Retrying immediately...`,
            lastError.message || lastError,
        );
        return;
    }
    await notifyRetryAndWait({ lastError, attempt, signal, maxRetries, notify });
}

/**
 * Announce a retry wait and sleep it out. The delay policy and the wait stay
 * together here; the abort signal cuts the wait short.
 * @param {object} p
 * @param {Error & { status?: number, response?: { status?: number } }} p.lastError - The error that triggered the retry.
 * @param {number} p.attempt - Zero-based attempt index.
 * @param {AbortSignal} p.signal - Signal that cuts the wait short.
 * @param {number} p.maxRetries - Maximum retry count for this route.
 * @param {import('./notify.js').NotifyAdapter} p.notify - Notify adapter for the retry notice.
 */
async function notifyRetryAndWait({ lastError, attempt, signal, maxRetries, notify }) {
    const delay = computeRetryDelay(lastError, attempt);
    const delaySec = (delay / 1000).toFixed(1);
    const status = lastError?.status || lastError?.response?.status || '?';
    warn(
        `Attempt ${attempt + 1} failed (${status}). Retrying in ${delaySec}s...`,
        lastError.message || lastError,
    );
    notify.transient({
        kind: NOTIFY_EVENTS.RETRY_WAIT,
        attempt,
        delayMs: delay,
        maxRetries,
    });
    await sleepOrAbort(delay, signal);
}

/**
 * @param {Error & { retryable?: boolean, message?: string, status?: number, response?: { status?: number } }} error
 * @param {boolean} signalAborted
 */
export function classifyAttemptRetryStatus(error, signalAborted) {
    if (signalAborted || error.message === 'Aborted by user') {
        return {
            aborted: true,
            shouldRetry: false,
            hardFailover: false,
        };
    }

    if (isHardNetworkError(error)) {
        return {
            aborted: false,
            shouldRetry: false,
            hardFailover: true,
        };
    }

    return {
        aborted: false,
        shouldRetry: isRetryableError(error),
        hardFailover: false,
    };
}
/**
 * @param {object} p
 * @param {{ status: string }} p.attemptResult - Attempt result; `rejected` marks an Output Hygiene validation failure
 * @param {number} p.attempt - Zero-based attempt index
 * @param {number} p.maxRetries - Maximum retry count for this route
 */
export function shouldSwitchToRepairRecall({ attemptResult, attempt, maxRetries }) {
    return attempt < maxRetries && attemptResult.status === 'rejected';
}

/**
 * Output-hygiene defects (`integrity-rejected`, `size-rejected`, `cn-rejected`)
 * are non-empty model outputs repaired immediately with feedback; sleeping on
 * exponential backoff only stalls the user. Empty responses keep backoff in
 * case an upstream provider is dropping connections.
 * @param {{ status: string, reason?: string }} attemptResult
 */
function shouldSkipRetryBackoff(attemptResult) {
    return attemptResult.status === 'rejected' && attemptResult.reason !== 'empty';
}

/**
 * @param {Pick<AttemptResult, 'status' | 'retryable' | 'refusal'>} attemptResult - Attempt result
 * @param {number} attempt - Zero-based attempt index
 * @param {number} maxRetries - Maximum retry count for this route
 * @param {boolean} [hasFallback] - True when another route follows this hop
 * @returns {'' | 'hard-failover' | 'refusal-failover' | 'non-retryable' | 'primary-probe-failed' | 'retries-exhausted'}
 */
export function getRetryStopReason(attemptResult, attempt, maxRetries, hasFallback = false) {
    if (attemptResult.status === 'hard-failover') {
        return 'hard-failover';
    }
    if (attemptResult.status === 'guard-stopped') {
        return 'non-retryable';
    }
    if (attemptResult.status === 'failed' && !attemptResult.retryable) {
        return 'non-retryable';
    }
    if (
        hasFallback &&
        attemptResult.status === 'rejected' &&
        attemptResult.refusal &&
        attempt >= Math.min(maxRetries, REFUSAL_PRIMARY_MAX_RETRIES)
    ) {
        return 'refusal-failover';
    }
    if (attempt >= maxRetries) {
        return maxRetries === 0 ? 'primary-probe-failed' : 'retries-exhausted';
    }
    return '';
}

function createAttemptLogState() {
    return {
        status: 'failed',
        cleanedResult: '',
        error: null,
    };
}

/**
 * @param {{ status: string, cleanedResult: string, error: Error | null }} logState - Mutable log state
 * @param {AttemptResult} result - Attempt outcome
 */
function updateAttemptLogState(logState, result) {
    logState.status = getAttemptLogStatus(result);
    logState.cleanedResult = result.text || '';
    logState.error = result.status === 'completed' ? null : result.error || null;
}

function getAttemptLogStatus(result) {
    if (result.status === 'completed') {
        return 'success';
    }
    if (result.status === 'aborted') {
        return 'aborted';
    }
    if (result.status === 'rejected') {
        return result.reason || 'failed';
    }
    if (result.status === 'hard-failover') {
        return 'hard-failover';
    }
    if (result.status === 'guard-stopped') {
        return 'easy-context-guard';
    }
    return 'failed';
}

/**
 * @param {object} p
 * @param {string} p.label - Human-readable call label
 * @param {string} p.routeLabel - Connection route label
 * @param {number} p.attempt - Zero-based attempt number
 * @param {string} p.status
 * @param {number} p.durationMs
 * @param {string} p.systemPrompt - System prompt sent to the summarizer
 * @param {string} p.prompt - User prompt sent to the summarizer
 * @param {string} p.recall - The recall message closing the request
 * @param {string} p.cleanedResult - Cleaned summary text
 * @param {Error | null} p.error - Attempt error
 */
export function logLlmAttemptTransaction({
    label,
    routeLabel,
    attempt,
    status,
    durationMs,
    systemPrompt,
    prompt,
    recall,
    cleanedResult,
    error: attemptError,
}) {
    if (!isPromptLogEnabled()) {
        return;
    }

    const inputLogEnabled = isPromptInputLogEnabled();
    const outputLogEnabled = isPromptOutputLogEnabled();
    const title =
        `${LOG_PREFIX} [LLM] ${label} - ${status.toUpperCase()} ` +
        `(${(durationMs / 1000).toFixed(1)}s, ${routeLabel} attempt ${attempt + 1})`;

    console.groupCollapsed(title);
    try {
        if (inputLogEnabled) {
            console.log(
                JSON.stringify(
                    buildLlmInputLog({
                        label,
                        routeLabel,
                        attempt,
                        systemPrompt,
                        prompt,
                        recall,
                    }),
                    null,
                    2,
                ),
            );
        }
        if (outputLogEnabled) {
            console.log(
                JSON.stringify(
                    buildLlmOutputLog({
                        label,
                        routeLabel,
                        attempt,
                        status,
                        cleanedResult,
                        attemptError,
                    }),
                    null,
                    2,
                ),
            );
        }
    } finally {
        console.groupEnd();
    }
}

/**
 * @param {object} p
 * @param {string} p.label
 * @param {string} p.routeLabel
 * @param {number} p.attempt
 * @param {string} p.systemPrompt
 * @param {string} p.prompt
 * @param {string} p.recall
 * @returns {object}
 */
function buildLlmInputLog({ label, routeLabel, attempt, systemPrompt, prompt, recall }) {
    const messages = [
        { role: 'system', content: systemPrompt || '' },
        { role: 'user', content: prompt || '' },
    ];
    if (recall) {
        messages.push({ role: 'user', content: recall });
    }
    return {
        type: 'summaryception.llm.input.v1',
        label,
        route: routeLabel,
        attempt: attempt + 1,
        messages,
    };
}

/**
 * @param {object} p
 * @param {string} p.label
 * @param {string} p.routeLabel
 * @param {number} p.attempt
 * @param {string} p.status
 * @param {string} p.cleanedResult
 * @param {Error | null} p.attemptError
 * @returns {object}
 */
function buildLlmOutputLog({ label, routeLabel, attempt, status, cleanedResult, attemptError }) {
    return {
        type: 'summaryception.llm.output.v1',
        label,
        route: routeLabel,
        attempt: attempt + 1,
        status,
        cleanedSummary: cleanedResult || '',
        error: attemptError ? serializeError(attemptError) : null,
    };
}

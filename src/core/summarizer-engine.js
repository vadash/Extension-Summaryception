import { getChat } from '../foundation/context.js';
import { ensureChatScIds } from '../foundation/message-identity.js';
import { sleep } from '../foundation/retry.js';
import { getChatStore } from '../foundation/chat-store.js';
import { getEffectiveSettings, getSettings, saveSettings } from '../foundation/settings.js';
import { debug, info, trace, warn } from '../foundation/logger.js';
import { runLayer0 } from './layer0-run.js';
import { getCurrentSummarizedBoundary } from './snippet-provenance.js';
import { drainPromotionOverflow } from './summarizer-promotion.js';
import { flushPendingChatSave, persistChatState } from './persist-state.js';
import { gateMicroficheMode } from './microfiche-engine.js';
import { formatTokenValue } from './token-count.js';
import {
    buildAutoSummaryRoutePlan,
    buildForceSummaryRoutePlan,
    buildSlopSummaryRoutePlan,
} from './summarization-routes.js';

export const ELASTIC_STRATEGIES = Object.freeze({
    FORCE: 'FORCE',
    SLOP: 'SLOP',
});

/**
 * @typedef {object} ManualRunProgress
 * @property {number} completed - Number of committed batches so far.
 * @property {number} failed - Number of failed batches so far.
 * @property {number} totalBatches - Estimated total batches for the run.
 */

/**
 * @typedef {object} ManualRunOptions
 * @property {AbortSignal} [signal] - Abort signal for cancelling the manual run.
 * @property {(progress: ManualRunProgress) => void} [onStart] - Called with initial progress.
 * @property {(progress: ManualRunProgress) => void} [onProgress] - Called after batch progress changes.
 * @property {import('./notify.js').NotifyAdapter} [notify] - Adapter for progress notices; absent runs stay silent.
 */

/**
 * @typedef {object} ManualRunnerDeps
 * @property {import('./summarizer-queue.js').SummarizerQueue} queue - Shared summarizer queue.
 * @property {() => void} refreshUi - Refreshes visible extension UI state.
 * @property {import('./summarizer-usage.js').UsageLedger['withRun']} withRun - Runs work inside a usage accounting scope.
 * @property {import('./foreground-gate.js').ForegroundGate} gate - Foreground Gate every prompt mutation of the run crosses.
 * @property {import('./summarizer-request.js').SummarizerDispatch['call']} dispatch - Summarizer Dispatch whose call runs every summarizer request.
 * @property {{ canInlineImages?: boolean, imageBudget?: unknown }} [microficheHost] - Injected image-inline capability probe the Microfiche gate reads.
 */

/**
 * Options the automatic cycle threads through to the Microfiche gate.
 * @typedef {object} ElasticAutoCycleOptions
 * @property {() => import('./microfiche-engine.js').MicroficheSealedPlans | null} [getSealedPlans] - Reads the current writer seal.
 * @property {() => void} [refreshUi] - Refreshes visible extension UI state.
 * @property {import('./notify.js').NotifyAdapter} [notify] - Adapter for progress notices; absent runs stay silent.
 * @property {import('./foreground-gate.js').ForegroundGate} gate - Foreground Gate the automatic cycle crosses.
 * @property {import('./summarizer-request.js').SummarizerDispatch['call']} dispatch - Summarizer Dispatch whose call runs the automatic cycle.
 * @property {{ canInlineImages?: boolean, imageBudget?: unknown }} [microficheHost] - Injected image-inline capability probe the Microfiche gate reads.
 */

/**
 * @param {import('./summarizer-queue.js').SummarizerQueueContext} queue
 * @param {ElasticAutoCycleOptions} opts
 * @returns {Promise<SummarizationRunOutcome>}
 */
export async function runElasticAutoCycle(
    queue,
    {
        refreshUi,
        notify,
        gate,
        dispatch,
        microficheHost = { canInlineImages: false },
        getSealedPlans,
    },
) {
    if ((await gate.promptWorkGate('auto worker', { refreshUi })) === 'blocked') {
        queue.setPhase('paused');
        return { status: 'blocked' };
    }

    const s = getEffectiveSettings();
    if (!s.enabled || s.autoPaused) {
        queue.setPhase('paused');
        return { status: 'idle' };
    }

    if (!gateMicroficheMode({ settings: s, host: microficheHost, notify }).ok) {
        queue.setPhase('paused');
        return { status: 'blocked' };
    }

    const prepared = await prepareSummaryCycle();
    queue.setPhase('promoting');
    const promotion = await drainPromotionOverflow({
        maxConsecutiveFailures: 1,
        notify,
        gate,
        dispatch,
    });
    if (promotion.attempts > 0 || promotion.status !== 'completed') {
        return promotion;
    }

    const routePlan = await buildAutoSummaryRoutePlan(
        prepared.chat,
        prepared.store,
        s,
        getSealedPlans?.(),
    );
    logRoutePlan(routePlan, s);

    if (!routePlan.ready) {
        return { status: 'idle' };
    }

    queue.setPhase('layer0');
    return await processRoutePlan(routePlan, notify, gate, dispatch);
}

/**
 * Run Force Summarize or Slop Breaker through the shared engine.
 * The engine builds its own route plan; callers only pass run options.
 * @param {ManualRunnerDeps} deps
 * @param {'FORCE' | 'SLOP'} strategy
 * @param {ManualRunOptions} [options]
 * @returns {Promise<ManualRunOutcome>}
 */
export async function runManual(deps, strategy, options = {}) {
    const manualStrategy = MANUAL_STRATEGIES[strategy];
    if (!manualStrategy) {
        return deriveManualRunOutcome(createManualRunTally());
    }
    return await deps.withRun(manualStrategy.usageLabel, async () => {
        if (!(await prepareManualRun(deps, `manual ${strategy.toLowerCase()}`))) {
            return deriveManualRunOutcome({ ...createManualRunTally(), blocked: true });
        }

        if (
            !gateMicroficheMode({
                settings: getEffectiveSettings(),
                host: deps.microficheHost ?? { canInlineImages: false },
                notify: options.notify,
            }).ok
        ) {
            return deriveManualRunOutcome({ ...createManualRunTally(), blocked: true });
        }

        const prepared = await prepareSummaryCycle();
        const initialRoutePlan = await manualStrategy.buildBatch(prepared);
        const targetIndex = initialRoutePlan.targetIndex;
        if (!initialRoutePlan.ready || typeof targetIndex !== 'number') {
            return deriveManualRunOutcome(createManualRunTally());
        }

        const tally = await executeManualTask(
            deps,
            manualStrategy,
            { targetIndex, totalBatches: initialRoutePlan.totalBatches },
            options,
        );
        const promotionStatus = await normalizeManualMemory(
            tally,
            options.notify,
            deps.gate,
            deps.dispatch,
        );
        deps.refreshUi();
        return deriveManualRunOutcome(
            { ...tally, blocked: tally.blocked || promotionStatus === 'blocked' },
            {
                targetReached: isManualTargetReached(targetIndex),
                promotionCompleted: promotionStatus === 'completed',
            },
        );
    });
}

/**
 * @typedef {object} PauseLatchDeps
 * @property {import('./summarizer-queue.js').SummarizerQueue} queue - Shared summarizer queue: isBusy reports live work, stop settles it, request kicks the resume cycle.
 */

/**
 * Stop half of the Pause Latch seam. Callers only map the returned status to
 * a notice; the abort and the persisted latch stay inside this seam.
 * @param {PauseLatchDeps} deps
 * @returns {Promise<'paused' | 'already-paused' | 'idle'>}
 */
export async function pauseAutoSummarization(deps) {
    if (!deps.queue.isBusy()) {
        return getSettings().autoPaused ? 'already-paused' : 'idle';
    }
    deps.queue.stop();
    const s = getSettings();
    s.autoPaused = true;
    saveSettings();
    return 'paused';
}

/**
 * Resume half of the Pause Latch seam. Callers only map the returned status
 * to a notice; the kicked cycle is fire-and-forget.
 * @param {PauseLatchDeps} deps
 * @returns {Promise<'resumed' | 'not-paused'>}
 */
export async function resumeAutoSummarization(deps) {
    const s = getSettings();
    if (!s.autoPaused) {
        return 'not-paused';
    }
    s.autoPaused = false;
    saveSettings();
    void deps.queue.request().catch((e) => warn('Resume-triggered summary failed:', e));
    return 'resumed';
}

/**
 * Describe the manual work one strategy would run, without preflight or side effects.
 * @param {'FORCE' | 'SLOP'} strategy
 * @returns {Promise<{ ready: boolean, backlog: number }>}
 */
export async function describeManualRun(strategy) {
    const manualStrategy = MANUAL_STRATEGIES[strategy];
    if (!manualStrategy) {
        return { ready: false, backlog: 0 };
    }
    // Synthetic prepared context: route planners are index-only, preflight is skipped.
    const plan = await manualStrategy.buildBatch({ chat: getChat(), store: getChatStore() });
    return {
        ready: plan.ready,
        backlog: Math.max(plan.batchTurns.length, plan.overflowCount),
    };
}

/**
 * Run a route plan and apply the auto-run gate on top of the run outcome. A run
 * that waited for the Foreground Gate or found no work is terminal, not failed.
 * @param {import('./summarization-routes.js').SummaryRoutePlan} routePlan
 * @param {import('./notify.js').NotifyAdapter | undefined} notify - Notify adapter for automatic runs.
 * @param {import('./foreground-gate.js').ForegroundGate} gate - Foreground Gate the run crosses.
 * @param {import('./summarizer-request.js').SummarizerDispatch['call']} dispatch - Summarizer Dispatch the run calls through.
 * @returns {Promise<SummarizationRunOutcome>}
 */
async function processRoutePlan(routePlan, notify, gate, dispatch) {
    const outcome = await runLayer0(routePlan, { notify, gate, dispatch });

    if (outcome.status === 'blocked' || outcome.status === 'idle') {
        return outcome;
    }
    if (outcome.status !== 'completed') {
        debug('Route batch failed, stopping summarization cycle to avoid retry loop.');
        return outcome;
    }
    if ((await gate.promptWorkGate('route plan')) === 'blocked') {
        return { ...outcome, status: 'blocked' };
    }
    return outcome;
}

const isManualTargetReached = (targetIndex) =>
    getCurrentSummarizedBoundary(getChat(), getChatStore()) >= targetIndex;

/**
 * Per-strategy manual run configuration. `assessCommit` turns the summarized
 * boundary movement around one batch commit into the batch result flags.
 * @typedef {object} ManualStrategy
 * @property {string} usageLabel - Usage accounting scope label for the run.
 * @property {(prepared?: { chat: ChatMessage[], store: SummaryceptionStore }, targetIndex?: number) => Promise<import('./summarization-routes.js').SummaryRoutePlan>} buildBatch - Builds the next route plan.
 * @property {(plan: import('./summarization-routes.js').SummaryRoutePlan, beforeIndex: number, afterIndex: number) => { committed: boolean, done?: boolean }} assessCommit - Boundary assessment for one committed batch.
 */

const MANUAL_STRATEGIES = Object.freeze({
    [ELASTIC_STRATEGIES.FORCE]: {
        usageLabel: 'force summarize catch-up',
        buildBatch: buildForceBatch,
        assessCommit: (_plan, beforeIndex, afterIndex) => ({
            committed: afterIndex > beforeIndex,
        }),
    },
    [ELASTIC_STRATEGIES.SLOP]: {
        usageLabel: 'slop breaker',
        buildBatch: buildSlopBatch,
        assessCommit: (plan, _beforeIndex, afterIndex) => ({
            committed: plan.sourceEndIdx !== undefined && afterIndex >= plan.sourceEndIdx,
            done: plan.targetIndex !== undefined && afterIndex >= plan.targetIndex,
        }),
    },
});

/**
 * Build the next Force Summarize route plan.
 * @param {{ chat: ChatMessage[], store: SummaryceptionStore }} [prepared]
 * @returns {Promise<import('./summarization-routes.js').SummaryRoutePlan>}
 */
async function buildForceBatch(prepared) {
    const cycle = prepared || (await prepareSummaryCycle());
    const plan = await buildForceSummaryRoutePlan(cycle.chat, cycle.store, getEffectiveSettings());
    trace(`Current visible turns: ${plan.visibleTurnCount}, plan reason: ${plan.reason}`);
    return plan;
}

/**
 * Build the next Slop Breaker route plan. The first plan resolves its own cut;
 * later batches pin the same fixed target boundary.
 * @param {{ chat: ChatMessage[], store: SummaryceptionStore }} [prepared]
 * @param {number} [targetIndex] Fixed chat index the run should summarize through.
 * @returns {Promise<import('./summarization-routes.js').SummaryRoutePlan>}
 */
async function buildSlopBatch(prepared, targetIndex) {
    const cycle = prepared || (await prepareSummaryCycle());
    return await buildSlopSummaryRoutePlan(
        cycle.chat,
        cycle.store,
        getEffectiveSettings(),
        typeof targetIndex === 'number' ? { targetIndex } : {},
    );
}

/**
 * Drive one manual run batch loop to completion.
 * @param {ManualRunnerDeps} deps
 * @param {ManualStrategy} strategy
 * @param {{ targetIndex: number, totalBatches: number }} target - Values captured from the initial route plan.
 * @param {ManualRunOptions} options
 * @returns {Promise<ManualRunTally>}
 */
async function executeManualTask(deps, strategy, target, options) {
    const tally = createManualRunTally({ totalBatches: target.totalBatches });
    let consecutiveFailures = 0;
    const runToken = deps.queue.beginRun('manual-run');

    try {
        options.onStart?.(createProgress(tally));

        while (!isCancelled(options.signal) && !runToken.isStopped()) {
            const batch = await strategy.buildBatch(undefined, target.targetIndex);
            if (!batch?.ready) {
                break;
            }

            const result = await processStrategyBatch(batch, strategy, {
                notify: options.notify,
                gate: deps.gate,
                dispatch: deps.dispatch,
            });
            const step = await applyManualLoopStep({
                tally,
                result,
                signal: options.signal,
                runToken,
                notify: options.notify,
                gate: deps.gate,
                dispatch: deps.dispatch,
                consecutiveFailures,
            });
            consecutiveFailures = step.consecutiveFailures;
            if (step.exit) {
                break;
            }

            if (result.committed) {
                deps.refreshUi();
            }

            options.onProgress?.(createProgress(tally));
            await sleep(200);
        }

        if (isCancelled(options.signal) || runToken.isStopped()) {
            tally.aborted = true;
        }
        return tally;
    } finally {
        runToken.end();
        await flushPendingChatSave();
    }
}

// Consecutive failed batches a manual run tolerates before halting.
const MANUAL_FAILURE_LIMIT = 3;

/**
 * The failure streak counts failed batches only: a committed batch resets it,
 * and a success whose boundary did not move preserves it.
 * @param {object} step - One loop step's inputs.
 * @param {import('./summarizer-queue.js').WorkGateRun} step.runToken - The run's work gate lease; a stopped lease detects external stops.
 * @param {ManualRunTally} step.tally - Run state updated in place.
 * @param {{ success: boolean, committed: boolean, blocked: boolean, done?: boolean }} step.result - Batch result flags.
 * @param {AbortSignal} [step.signal] - Cancellation signal for the run.
 * @param {import('./notify.js').NotifyAdapter} [step.notify] - Notify adapter for promotions.
 * @param {import('./foreground-gate.js').ForegroundGate} step.gate - Foreground Gate the loop step asks before continuing.
 * @param {import('./summarizer-request.js').SummarizerDispatch['call']} step.dispatch - Summarizer Dispatch the promotion drain calls through.
 * @param {number} step.consecutiveFailures - Failure streak before this step.
 * @returns {Promise<{ exit: boolean, consecutiveFailures: number }>} Exit decision and the updated streak.
 */
async function applyManualLoopStep({
    tally,
    result,
    signal,
    runToken,
    notify,
    gate,
    dispatch,
    consecutiveFailures,
}) {
    if (result.blocked) {
        tally.blocked = true;
    } else if (result.success && result.committed) {
        tally.completed++;
        consecutiveFailures = 0;
        if ((await gate.promptWorkGate('manual outcome')) === 'blocked') {
            tally.blocked = true;
        }
    } else if (result.success) {
        // A completed run that moved nothing has no batch to count, so the loop
        // halts instead of re-planning the same work.
        tally.blocked = true;
    } else {
        tally.failed++;
    }

    if (result.success && result.committed) {
        const promotion = await normalizePromotions(notify, gate, dispatch);
        if (promotion.status === 'blocked') {
            tally.blocked = true;
        } else if (promotion.status === 'failed') {
            // A drain that gave up is not a failed batch: the run still
            // committed its work, so it reports partial, not failed.
            tally.promotionFailed = true;
            return { exit: true, consecutiveFailures };
        }
    }

    if (result.done || tally.blocked) {
        return { exit: true, consecutiveFailures };
    }
    if (isCancelled(signal) || runToken.isStopped()) {
        tally.aborted = true;
        return { exit: true, consecutiveFailures };
    }

    if (!result.success) {
        consecutiveFailures++;
        tally.failureLimitReached = consecutiveFailures >= MANUAL_FAILURE_LIMIT;
    }
    return { exit: tally.failureLimitReached, consecutiveFailures };
}

/**
 * Run one route plan through the strategy's boundary assessment.
 * @param {import('./summarization-routes.js').SummaryRoutePlan} plan
 * @param {ManualStrategy} strategy
 * @param {object} p - The notify adapter, Foreground Gate, and summarizer dispatch the batch runs through.
 * @param {import('./notify.js').NotifyAdapter | undefined} p.notify
 * @param {import('./foreground-gate.js').ForegroundGate} p.gate
 * @param {import('./summarizer-request.js').SummarizerDispatch['call']} p.dispatch - Summarizer Dispatch the run calls through.
 * @returns {Promise<{ success: boolean, committed: boolean, blocked: boolean, done?: boolean }>}
 */
async function processStrategyBatch(plan, strategy, { notify, gate, dispatch }) {
    const beforeIndex = getCurrentSummarizedBoundary(getChat(), getChatStore());
    const outcome = await runLayer0(plan, { notify, gate, dispatch });
    const afterIndex = getCurrentSummarizedBoundary(getChat(), getChatStore());
    return {
        success: outcome.status === 'completed',
        blocked: outcome.status === 'blocked',
        ...strategy.assessCommit(plan, beforeIndex, afterIndex),
    };
}

async function normalizeManualMemory(tally, notify, gate, dispatch) {
    if (
        tally.aborted ||
        tally.blocked ||
        tally.completed === 0 ||
        tally.failed > 0 ||
        tally.promotionFailed
    ) {
        return 'skipped';
    }
    if ((await gate.promptWorkGate('manual promotion')) === 'blocked') {
        info('Manual promotion deferred; prompt mutation guard is active.');
        return 'blocked';
    }
    return (await normalizePromotions(notify, gate, dispatch)).status;
}

async function normalizePromotions(notify, gate, dispatch) {
    return await drainPromotionOverflow({ maxConsecutiveFailures: 3, notify, gate, dispatch });
}

async function prepareManualRun(deps, recoverReason) {
    return (
        (await deps.gate.promptWorkGate(recoverReason, { refreshUi: deps.refreshUi })) === 'open'
    );
}

/**
 * @param {Partial<ManualRunTally>} [overrides]
 * @returns {ManualRunTally}
 */
function createManualRunTally(overrides = {}) {
    return {
        completed: 0,
        failed: 0,
        totalBatches: 0,
        aborted: false,
        blocked: false,
        failureLimitReached: false,
        promotionFailed: false,
        ...overrides,
    };
}

/**
 * @param {ManualRunTally} tally
 * @returns {ManualRunProgress}
 */
function createProgress(tally) {
    return {
        completed: tally.completed,
        failed: tally.failed,
        totalBatches: tally.totalBatches,
    };
}

function isCancelled(signal) {
    return Boolean(signal?.aborted);
}

function logRoutePlan(routePlan, s) {
    const stats = routePlan.tokenStats;
    trace(
        `Mode: ${s.memoryMode}, recent: ${formatTokenValue(stats.verbatimTokens)}/` +
            `${formatTokenValue(stats.verbatimBudget)}, queued: ${formatTokenValue(stats.queuedTokens)}/` +
            `${formatTokenValue(stats.queuedBudget)}, partitions: ${stats.partitionCount}`,
    );
}

/**
 * Structured result of one run level: summarizer request, batch commit,
 * promotion drain, auto cycle, or manual run. Producers fill the count fields
 * they know. The summarizer response `text` never travels above the request
 * runner.
 * @typedef {object} SummarizationRunOutcome
 * @property {'completed' | 'partial' | 'aborted' | 'blocked' | 'failed' | 'idle'} status - Terminal run status; `idle` marks no eligible work, `partial` a run that stopped short of its intended work.
 * @property {number} [attempts] - Promotions attempted by a drain.
 * @property {number} [completed] - Batches committed successfully.
 * @property {number} [failed] - Batches that failed.
 * @property {number} [totalBatches] - Batches planned for the run.
 */

/**
 * Structured result of one summarizer request (ADR-0019). The deepest shared
 * request entry returns this instead of an empty-string sentinel. Completed
 * outcomes carry text that already passed every output check under the
 * returned Call Profile, so callers never re-validate it (ADR-0008).
 * @typedef {{ status: 'completed', text: string, profile: import('./call-profile.js').CallProfile }
 *     | { status: 'aborted' | 'blocked' }
 *     | { status: 'failed', attempts?: number }} RunOutcome
 */

/**
 * The run state one manual run accumulates before its verdict: counts plus the
 * reasons its loop stopped. Reasons are not outcomes; only
 * `deriveManualRunOutcome` turns them into one.
 * @typedef {object} ManualRunTally
 * @property {number} completed - Batches committed.
 * @property {number} failed - Batches that failed.
 * @property {number} totalBatches - Batches planned for the run.
 * @property {boolean} aborted - The user or the Work Gate stopped the run.
 * @property {boolean} blocked - The Foreground Gate closed.
 * @property {boolean} failureLimitReached - The run gave up on consecutive failures.
 * @property {boolean} promotionFailed - The post-commit promotion drain gave up this run.
 */

/**
 * Terminal result of one manual run: the status that selects the notice, plus
 * the counts the notice reports.
 * @typedef {object} ManualRunOutcome
 * @property {'completed' | 'partial' | 'aborted' | 'blocked' | 'failed' | 'idle'} status - One verdict per run (see deriveManualRunOutcome).
 * @property {number} completed - Batches committed.
 * @property {number} failed - Batches that failed.
 * @property {number} totalBatches - Batches planned for the run.
 */

/**
 * One manual run's verdict. Precedence: an abort outranks the gate, the gate
 * outranks giving up, and giving up outranks progress. Only a run that reached
 * its target with no failures and a drained promotion is `completed`; a run
 * that stopped short of its target is `partial`, and one that neither committed
 * nor failed a batch did nothing at all.
 * @param {ManualRunTally} tally
 * @param {{ targetReached?: boolean, promotionCompleted?: boolean }} [facts] - What the loop cannot see: the target boundary and the promotion drain.
 * @returns {ManualRunOutcome}
 */
export function deriveManualRunOutcome(
    tally,
    { targetReached = false, promotionCompleted = false } = {},
) {
    const { aborted, blocked, completed, failed, failureLimitReached, totalBatches } = tally;
    /** @type {ManualRunOutcome['status']} */
    let status = 'partial';
    if (aborted) {
        status = 'aborted';
    } else if (blocked) {
        status = 'blocked';
    } else if (failureLimitReached) {
        status = 'failed';
    } else if (completed === 0 && failed === 0) {
        status = 'idle';
    } else if (completed > 0 && failed === 0 && targetReached && promotionCompleted) {
        status = 'completed';
    }
    return { status, completed, failed, totalBatches };
}

/**
 * Assign stable IDs without changing chat contents.
 * @returns {Promise<{ chat: ChatMessage[], store: SummaryceptionStore }>}
 */
export async function prepareSummaryCycle() {
    const chat = getChat();
    const assigned = ensureChatScIds(chat);
    const store = getChatStore();
    if (assigned) {
        await persistChatState();
    }
    return { chat, store };
}

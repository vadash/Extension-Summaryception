import { buildChatWindowPlan, readSealedRawBilling } from './chat-window-planner.js';
import { getSlopBreakerPlan } from './slop-breaker.js';

export const SUMMARY_ROUTES = Object.freeze({
    STANDARD_AUTO: 'standard-auto',
    CACHE_AUTO: 'cache-auto',
    FORCE: 'force',
    SLOP: 'slop',
});

export const SUMMARY_COMMIT_MODES = Object.freeze({
    TURNS: 'turns',
    TURNS_WITH_SOURCE_END: 'turns-with-source-end',
    ATOMIC_PARTITIONS: 'atomic-partitions',
});

/**
 * @typedef {object} SummaryRouteTokenStats
 * @property {number} [verbatimTokens] Final token count of the verbatim tail.
 * @property {boolean} [verbatimEstimated] Whether the verbatim count is an estimate.
 * @property {number} [verbatimBudget] Configured verbatim token budget.
 * @property {number} [queuedTokens] Final token count of the queued window.
 * @property {boolean} [queuedEstimated] Whether the queued count is an estimate.
 * @property {number} [queuedBudget] Configured queued token budget.
 * @property {number} partitionCount Partitions covering the planned source span.
 */

/**
 * @typedef {object} SummaryRoutePlan
 * @property {string} route Selected route identifier from `SUMMARY_ROUTES`.
 * @property {boolean} ready True when the route can run a summarization batch now.
 * @property {string} reason Underlying chat window plan reason.
 * @property {string} commitMode Store commit strategy from `SUMMARY_COMMIT_MODES`.
 * @property {number} sourceStartIdx First chat index in the oldest summarizable segment.
 * @property {import('./chatutils.js').AssistantTurn[]} batchTurns Turns selected for the current batch.
 * @property {import('./partition-planner.js').SourcePartition[]} partitions Source partitions to commit.
 * @property {number} overflowCount Eligible turns awaiting summarization.
 * @property {number} totalBatches Batches the route runs, 0 when not ready.
 * @property {number} [sourceEndIdx] Optional exclusive end of the source window.
 * @property {number} [targetIndex] Numeric target boundary the run must reach.
 * @property {number} [visibleTurnCount] Assistant turns in the live chat window.
 * @property {SummaryRouteTokenStats} tokenStats Token counts and budgets backing the route.
 */

/**
 * Build the automatic route plan selected by the active memory mode.
 * @param {ChatMessage[]} chat
 * @param {SummaryceptionStore} store
 * @param {ExtensionSettings} settings
 * @param {import('./microfiche-pages.js').MicroficheSealedPlans | null} [sealedPlans] - Writer-owned plans.
 * @returns {Promise<SummaryRoutePlan>}
 */
export async function buildAutoSummaryRoutePlan(chat, store, settings, sealedPlans = null) {
    const plan = await buildChatWindowPlan(chat, store, settings, { sealedPlans });
    const atomic = settings.atomicPartitions === true;
    if (atomic) {
        return {
            route: SUMMARY_ROUTES.CACHE_AUTO,
            ready: plan.reason === 'ready',
            reason: plan.reason,
            commitMode: SUMMARY_COMMIT_MODES.ATOMIC_PARTITIONS,
            sourceStartIdx: plan.sourceStartIdx,
            partitions: plan.partitions.slice(0, 1),
            batchTurns: plan.partitions[0]?.turns || [],
            overflowCount: plan.overflowCount,
            totalBatches: plan.reason === 'ready' ? 1 : 0,
            visibleTurnCount: plan.visibleTurnCount,
            tokenStats: { ...buildWindowTokenStats(plan), partitionCount: 1 },
        };
    }
    return buildTurnRoute({
        route: SUMMARY_ROUTES.STANDARD_AUTO,
        ready: plan.reason !== 'none',
        plan,
        batchTurns: selectLayer0BatchTurns(plan),
        totalBatches: 1,
    });
}

/**
 * Flat auto-work read model for status rendering. The token fields bill the
 * prompt cost, not the live text: sealed Frozen Pages bill their frame tokens
 * and the text they hold stops billing as text, so each span carries its
 * surviving text tail plus the image share that covers it. The image fields
 * let the View Model color that share as its own segment.
 * @typedef {object} AutoWorkReadModel
 * @property {boolean} ready Whether an automatic batch is ready now.
 * @property {number} backlog Eligible turns awaiting summarization.
 * @property {number} verbatimTokens Billed token cost of the recent span.
 * @property {boolean} verbatimEstimated Whether the recent text tail is an estimate.
 * @property {number} verbatimImageTokens Frame tokens billed for the recent span.
 * @property {number} queuedTokens Billed token cost of the queued span.
 * @property {boolean} queuedEstimated Whether the queued text tail is an estimate.
 * @property {number} queuedImageTokens Frame tokens billed for the queued span.
 */

/**
 * @param {ChatMessage[]} chat
 * @param {SummaryceptionStore} store
 * @param {ExtensionSettings} settings
 * @param {import('./microfiche-pages.js').MicroficheSealedPlans | null} [sealedPlans] - Writer-owned plans.
 * @returns {Promise<AutoWorkReadModel>}
 */
export async function describeAutoWork(chat, store, settings, sealedPlans = null) {
    const plan = await buildAutoSummaryRoutePlan(chat, store, settings, sealedPlans);
    return {
        ready: plan.ready,
        backlog: Math.max(plan.batchTurns.length, plan.overflowCount),
        ...describeBilledSpans(plan.tokenStats, readSealedRawBilling(settings, sealedPlans)),
    };
}

/**
 * Split billed raw spend across the recent and queued spans. The Raw Seal
 * starts at the oldest live message, so its frames hold the oldest text first:
 * the queued span pays for the covered text it owns, then the recent span pays
 * for any spill. Image tokens follow the held text, because a frame's cost
 * belongs to the pages it replaced. A tail that is fully covered bills no text
 * and carries no estimate.
 * @param {SummaryRouteTokenStats} stats Route text stats for both spans.
 * @param {{ imageTokens: number, heldTokens: number }} rawBilling Sealed raw spend.
 * @returns {{ verbatimTokens: number, verbatimEstimated: boolean, verbatimImageTokens: number, queuedTokens: number, queuedEstimated: boolean, queuedImageTokens: number }}
 */
function describeBilledSpans(stats, rawBilling) {
    const verbatimLive = stats.verbatimTokens ?? 0;
    const queuedLive = stats.queuedTokens ?? 0;
    const heldTokens = rawBilling.heldTokens;
    const queuedHeld = Math.min(queuedLive, heldTokens);
    const verbatimHeld = Math.min(verbatimLive, Math.max(0, heldTokens - queuedLive));
    const queuedImageTokens =
        heldTokens > 0 ? Math.round((rawBilling.imageTokens * queuedHeld) / heldTokens) : 0;
    const verbatimTail = verbatimLive - verbatimHeld;
    const queuedTail = queuedLive - queuedHeld;
    return {
        verbatimTokens: verbatimTail + rawBilling.imageTokens - queuedImageTokens,
        verbatimEstimated: verbatimTail > 0 && (stats.verbatimEstimated ?? false),
        verbatimImageTokens: rawBilling.imageTokens - queuedImageTokens,
        queuedTokens: queuedTail + queuedImageTokens,
        queuedEstimated: queuedTail > 0 && (stats.queuedEstimated ?? false),
        queuedImageTokens,
    };
}

/**
 * @param {ChatMessage[]} chat
 * @param {SummaryceptionStore} store
 * @param {ExtensionSettings} settings
 * @returns {Promise<SummaryRoutePlan>}
 */
export async function buildForceSummaryRoutePlan(chat, store, settings) {
    const plan = await buildChatWindowPlan(chat, store, settings, { ignoreReadiness: true });
    return buildTurnRoute({
        route: SUMMARY_ROUTES.FORCE,
        ready: plan.reason !== 'none',
        plan,
        batchTurns: selectLayer0BatchTurns(plan),
        totalBatches: plan.partitions.length,
        targetIndex: plan.queuedEndIdx,
    });
}

/**
 * @param {ChatMessage[]} chat
 * @param {SummaryceptionStore} store
 * @param {ExtensionSettings} settings
 * @param {{ targetIndex?: number }} [opts]
 * @returns {Promise<SummaryRoutePlan>}
 */
export async function buildSlopSummaryRoutePlan(chat, store, settings, opts = {}) {
    const plan = await getSlopBreakerPlan(chat, store, settings, opts);
    return {
        route: SUMMARY_ROUTES.SLOP,
        ready: plan.reason === 'ready',
        reason: plan.reason,
        commitMode: SUMMARY_COMMIT_MODES.TURNS_WITH_SOURCE_END,
        sourceStartIdx: plan.sourceStartIdx,
        batchTurns: plan.batchTurns,
        partitions: plan.partitions,
        overflowCount: plan.eligibleTurns.length,
        totalBatches: plan.totalBatches,
        sourceEndIdx: plan.sourceEndIdx,
        targetIndex: plan.targetIndex,
        tokenStats: { partitionCount: plan.partitions.length },
    };
}

/**
 * @param {import('./chat-window-planner.js').ChatWindowPlan} plan
 * @returns {SummaryRouteTokenStats}
 */
function buildWindowTokenStats(plan) {
    return {
        verbatimTokens: plan.verbatimTokens,
        verbatimEstimated: plan.verbatimStats.finalTokensEstimated,
        verbatimBudget: plan.verbatimBudget,
        queuedTokens: plan.queuedTokens,
        queuedEstimated: plan.queuedStats.finalTokensEstimated,
        queuedBudget: plan.queuedBudget,
        partitionCount: plan.partitions.length,
    };
}

/**
 * Build the shared turn-route plan shape from a chat window plan.
 * @param {object} p
 * @param {string} p.route
 * @param {boolean} p.ready
 * @param {import('./chat-window-planner.js').ChatWindowPlan} p.plan
 * @param {import('./chatutils.js').AssistantTurn[]} p.batchTurns
 * @param {number} p.totalBatches
 * @param {number} [p.targetIndex]
 * @returns {SummaryRoutePlan}
 */
function buildTurnRoute({ route, ready, plan, batchTurns, totalBatches, targetIndex }) {
    return {
        route,
        ready,
        reason: plan.reason,
        commitMode: SUMMARY_COMMIT_MODES.TURNS,
        sourceStartIdx: plan.sourceStartIdx,
        batchTurns,
        partitions: plan.partitions,
        overflowCount: plan.overflowCount,
        totalBatches: ready ? Math.max(1, totalBatches) : 0,
        visibleTurnCount: plan.visibleTurnCount,
        tokenStats: buildWindowTokenStats(plan),
        ...(typeof targetIndex === 'number' ? { targetIndex } : {}),
    };
}

function selectLayer0BatchTurns(plan) {
    return plan.reason === 'repair' ? plan.visibleTurns : plan.batchTurns;
}

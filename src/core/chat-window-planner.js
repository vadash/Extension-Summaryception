import { getCurrentSummarizedBoundary } from './snippet-provenance.js';
import { getPreservedMessageIndices } from './preserved-messages.js';
import { countedChatMessages, getAssistantTurns, toAssistantTurn } from './chatutils.js';
import { buildLayer0Partitions } from './partition-planner.js';
import { describeMicroficheBilling } from './token-budget.js';
import { addBudgetStats, createBudgetStats } from './token-count.js';

/**
 * @typedef {object} ChatWindowPlan
 * @property {'ready' | 'force' | 'repair' | 'none'} reason Window state this plan represents.
 * @property {number} sourceStartIdx First chat index eligible for summarization (summarized boundary + 1).
 * @property {number} queuedEndIdx Last assistant turn index inside the queued window, or -1 when empty.
 * @property {number} verbatimStartIdx First chat index kept verbatim after the queued window.
 * @property {import('./chatutils.js').AssistantTurn[]} visibleTurns Assistant turns in the live chat window.
 * @property {import('./chatutils.js').AssistantTurn[]} eligibleTurns Visible turns before the verbatim start, queued for summarization.
 * @property {import('./chatutils.js').AssistantTurn[]} batchTurns Turns of the first partition, that is, the current summarization batch.
 * @property {import('./partition-planner.js').SourcePartition[]} partitions Layer-0 source partitions covering the queued window.
 * @property {number} overflowCount Number of eligible turns awaiting summarization.
 * @property {number} softOverflowCount Eligible turns beyond the current batch.
 * @property {number} visibleTurnCount Number of assistant turns in the live window.
 * @property {import('./token-count.js').BudgetStats} liveStats Budget stats for the full live window.
 * @property {import('./token-count.js').BudgetStats} verbatimStats Budget stats for the verbatim tail.
 * @property {import('./token-count.js').BudgetStats} queuedStats Budget stats for the queued window.
 * @property {number} liveTokens Final token count of the live window.
 * @property {number} verbatimTokens Final token count of the verbatim tail.
 * @property {number} queuedTokens Final token count of the queued window.
 * @property {number} verbatimBudget Configured verbatim token budget.
 * @property {number} queuedBudget Configured queued token budget.
 * @property {boolean} tokenBudgetExceeded True when live tokens reach the combined verbatim and queued budgets.
 */

/**
 * Coerce a settings budget to a number, falling back to 0 when unset or invalid.
 * @param {unknown} value
 * @returns {number}
 */
const toTokenBudget = (value) => Number(value) || 0;
/**
 * Build one explicit recent/queued chat window plan for every automatic memory mode.
 * @param {ChatMessage[]} chat
 * @param {SummaryceptionStore} store
 * @param {ExtensionSettings} settings
 * @param {{ ignoreReadiness?: boolean, sealedPlans?: import('./microfiche-pages.js').MicroficheSealedPlans | null }} [opts]
 * @returns {Promise<ChatWindowPlan>}
 */
export async function buildChatWindowPlan(
    chat,
    store,
    settings,
    { ignoreReadiness = false, sealedPlans = null } = {},
) {
    const boundary = getCurrentSummarizedBoundary(chat, store);
    const preservedIndices = new Set(getPreservedMessageIndices(chat, store));
    const sourceStartIdx = findSourceStartIdx(chat, store, boundary, preservedIndices);
    const data = await collectLiveData(chat, sourceStartIdx, { settings, store });
    const verbatimBudget = toTokenBudget(settings.verbatimTokenBudget);
    const queuedBudget = toTokenBudget(settings.queuedTokenBudget);
    const rawBilling = readSealedRawBilling(settings, sealedPlans);
    const tokenBudgetExceeded = exceedsTriggerBudget(
        data.liveStats.finalTokens,
        rawBilling,
        verbatimBudget + queuedBudget,
    );
    const verbatimStartIdx = findVerbatimStart(data.entries, verbatimBudget, sourceStartIdx);
    const eligibleTurns = data.visibleTurns.filter((turn) => turn.index < verbatimStartIdx);
    const queuedEndIdx = eligibleTurns.at(-1)?.index ?? -1;
    const verbatimStats = getEntryStats(data.entries, verbatimStartIdx, chat.length - 1);
    const queuedStats = getEntryStats(data.entries, sourceStartIdx, queuedEndIdx);
    const shared = {
        store,
        sourceStartIdx,
        verbatimStartIdx,
        visibleTurns: data.visibleTurns,
        liveStats: data.liveStats,
        verbatimStats,
        verbatimBudget,
        queuedBudget,
        tokenBudgetExceeded,
    };
    const empty = (reason = /** @type {ChatWindowPlan['reason']} */ ('none')) =>
        buildPlan({ ...shared, queuedEndIdx, eligibleTurns, queuedStats, reason, partitions: [] });
    const readyBase = { chat, settings, ...shared, queuedEndIdx, eligibleTurns, queuedStats };

    if (data.entries.length === 0 || sourceStartIdx >= chat.length) {
        return empty();
    }

    if (ignoreReadiness) {
        if (data.visibleTurns.length === 0 || eligibleTurns.length === 0) {
            return empty();
        }
        return await buildReadyPlan({
            ...readyBase,
            reason: 'force',
        });
    }

    if (!tokenBudgetExceeded) {
        return empty();
    }
    if (eligibleTurns.length === 0) {
        return empty('repair');
    }
    if (
        !isAutomaticBatchReady({
            latestEntry: data.entries.at(-1),
            eligibleTurns,
            preservedIndices,
            sourceStartIdx,
            verbatimStartIdx,
            minSummaryTurns: settings.minSummaryTurns,
        })
    ) {
        return empty();
    }

    return await buildReadyPlan({ ...readyBase, reason: 'ready' });
}

/**
 * @param {object} readiness
 * @param {LiveEntry | undefined} readiness.latestEntry
 * @param {import('./chatutils.js').AssistantTurn[]} readiness.eligibleTurns
 * @param {Set<number>} readiness.preservedIndices
 * @param {number} readiness.sourceStartIdx
 * @param {number} readiness.verbatimStartIdx
 * @param {number} readiness.minSummaryTurns
 * @returns {boolean}
 */
function isAutomaticBatchReady({
    latestEntry,
    eligibleTurns,
    preservedIndices,
    sourceStartIdx,
    verbatimStartIdx,
    minSummaryTurns,
}) {
    if (!latestEntry || latestEntry.message.is_user) {
        return false;
    }
    return (
        isClosedSegment(
            preservedIndices,
            sourceStartIdx,
            verbatimStartIdx,
            eligibleTurns[0].index,
        ) || eligibleTurns.length >= minSummaryTurns
    );
}

/**
 * @param {Set<number>} preservedIndices
 * @param {number} sourceStartIdx
 * @param {number} verbatimStartIdx
 * @param {number} firstTurnIndex
 * @returns {boolean}
 */
function isClosedSegment(preservedIndices, sourceStartIdx, verbatimStartIdx, firstTurnIndex) {
    for (const index of preservedIndices) {
        if (index >= sourceStartIdx && index < verbatimStartIdx) {
            return firstTurnIndex < index;
        }
    }
    return false;
}
/**
 * The trigger line bills the prompt the run actually sends: each sealed Frozen
 * Page bills its frame tokens and the text it holds stops billing as text, so
 * the billed cost is the surviving tail plus the frames. An over-cap raw plan
 * asks for memory even when the text alone still fits, because the next full
 * image would not.
 * @param {number} liveTokens - Live window text tokens.
 * @param {{ overCap: boolean, imageTokens: number, heldTokens: number }} rawBilling - Sealed raw spend.
 * @param {number} bucketTokens - Combined verbatim and queued budget.
 * @returns {boolean} Whether summarization should run.
 */
function exceedsTriggerBudget(liveTokens, rawBilling, bucketTokens) {
    const tailTokens = Math.max(0, liveTokens - rawBilling.heldTokens);
    return rawBilling.overCap || tailTokens + rawBilling.imageTokens >= bucketTokens;
}

/**
 * The frozen-raw region's billed spend: frame tokens for the sealed images and
 * the text tokens those frames hold. The writer seals the Raw Seal for its
 * current Mutation Epoch, so the bars and the trigger read the same pages the
 * prompt ships. A custom geometry has no frame estimate, so image spend is
 * unknown and the raw text keeps billing at full price rather than inventing a
 * saving. Off or unsealed regions spend nothing.
 * @param {ExtensionSettings} settings - Settings carrying the frozen-raw toggle and budgets.
 * @param {import('./microfiche-pages.js').MicroficheSealedPlans | null} [sealedPlans] - Writer-owned plans.
 * @returns {{ overCap: boolean, imageTokens: number, heldTokens: number }}
 */
export function readSealedRawBilling(settings, sealedPlans = null) {
    const noSpend = { overCap: false, imageTokens: 0, heldTokens: 0 };
    if (settings?.microficheFrozenRawImages !== true) {
        return noSpend;
    }
    const plan = sealedPlans?.microficheRaw;
    if (plan === null || plan === undefined) {
        return noSpend;
    }
    const billing = describeMicroficheBilling({ microficheRaw: plan }, settings);
    if (billing === null || billing.imageTokens <= 0) {
        return { ...noSpend, overCap: plan.overCap === true };
    }
    return {
        overCap: plan.overCap === true,
        imageTokens: billing.imageTokens,
        heldTokens: billing.heldTokens,
    };
}

/**
 * @typedef {{ index: number, message: ChatMessage, stats: import('./token-count.js').CountedBudgetMessage }} LiveEntry
 * @typedef {{ entries: LiveEntry[], liveStats: import('./token-count.js').BudgetStats, visibleTurns: import('./chatutils.js').AssistantTurn[] }} LiveData
 * @typedef {Omit<ChatWindowPlan, 'batchTurns' | 'partitions' | 'overflowCount' | 'softOverflowCount' | 'visibleTurnCount' | 'liveTokens' | 'verbatimTokens' | 'queuedTokens'> & { chat: ChatMessage[], settings: ExtensionSettings, store: SummaryceptionStore }} ReadyPlanData
 */

/**
 * @param {ChatMessage[]} chat
 * @param {SummaryceptionStore} store
 * @param {number} boundary
 * @param {Set<number>} preservedIndices
 * @returns {number}
 */
function findSourceStartIdx(chat, store, boundary, preservedIndices) {
    const firstTurn = getAssistantTurns(chat, store).find((turn) => turn.index > boundary);
    let start = boundary + 1;
    if (!firstTurn) {
        return start;
    }
    for (const index of preservedIndices) {
        if (index >= start && index < firstTurn.index) {
            start = index + 1;
        }
    }
    return start;
}

/**
 * @param {ChatMessage[]} chat
 * @param {number} sourceStartIdx
 * @param {object} options
 * @param {ExtensionSettings} options.settings
 * @param {SummaryceptionStore} options.store
 * @returns {Promise<LiveData>}
 */
async function collectLiveData(chat, sourceStartIdx, { settings, store }) {
    const liveStats = createBudgetStats();
    const entries = [];
    const visibleTurns = [];

    for await (const { index, message, stats } of countedChatMessages(
        chat,
        sourceStartIdx,
        chat.length - 1,
        { settings, store },
    )) {
        addBudgetStats(liveStats, stats);
        entries.push({ index, message, stats });
        if (!message.is_user) {
            visibleTurns.push(toAssistantTurn(message, index));
        }
    }

    return { entries, liveStats, visibleTurns };
}

/**
 * Fraction of the verbatim budget the cut leaves as trigger headroom. The cut
 * line sits inside the budget, so a finished run lands below the full-budget
 * trigger line and token-count jitter cannot re-queue whole turns.
 * @constant {number}
 */
const VERBATIM_CUT_MARGIN = 0.1;

/**
 * Find the verbatim window start by walking backward until the margined budget
 * fills. The crossing entry joins the window whole, so the window stays below
 * the configured budget while summarization cuts ~10% deeper than the exact
 * budget line.
 * @param {LiveEntry[]} entries
 * @param {number} budget
 * @param {number} fallback
 * @returns {number}
 */
function findVerbatimStart(entries, budget, fallback) {
    const cutTarget = budget * (1 - VERBATIM_CUT_MARGIN);
    let tokens = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        tokens += entry.stats.finalTokens;
        if (tokens >= cutTarget) {
            return entry.index;
        }
    }
    return entries[0]?.index ?? fallback;
}

/**
 * @param {LiveEntry[]} entries
 * @param {number} startIdx
 * @param {number} endIdx
 * @returns {import('./token-count.js').BudgetStats}
 */
function getEntryStats(entries, startIdx, endIdx) {
    const stats = createBudgetStats();
    if (endIdx < startIdx) {
        return stats;
    }
    for (const entry of entries) {
        if (entry.index >= startIdx && entry.index <= endIdx) {
            addBudgetStats(stats, entry.stats);
        }
    }
    return stats;
}

/**
 * @param {ReadyPlanData} data
 * @returns {Promise<ChatWindowPlan>}
 */
async function buildReadyPlan(data) {
    const partitions = await buildLayer0Partitions({
        chat: data.chat,
        store: data.store,
        sourceStartIdx: data.sourceStartIdx,
        assistantTurns: data.eligibleTurns,
        settings: data.settings,
        finalSourceEndIdx: data.queuedEndIdx,
    });
    return buildPlan({ ...data, partitions });
}

function buildPlan({
    reason,
    sourceStartIdx,
    queuedEndIdx,
    verbatimStartIdx,
    visibleTurns,
    eligibleTurns,
    partitions,
    liveStats,
    verbatimStats,
    queuedStats,
    verbatimBudget,
    queuedBudget,
    tokenBudgetExceeded,
}) {
    const batchTurns = partitions[0]?.turns || [];
    return {
        reason,
        sourceStartIdx,
        queuedEndIdx,
        verbatimStartIdx,
        visibleTurns,
        eligibleTurns,
        batchTurns,
        partitions,
        overflowCount: eligibleTurns.length,
        softOverflowCount: Math.max(0, eligibleTurns.length - batchTurns.length),
        visibleTurnCount: visibleTurns.length,
        liveStats,
        verbatimStats,
        queuedStats,
        liveTokens: liveStats.finalTokens,
        verbatimTokens: verbatimStats.finalTokens,
        queuedTokens: queuedStats.finalTokens,
        verbatimBudget,
        queuedBudget,
        tokenBudgetExceeded,
    };
}

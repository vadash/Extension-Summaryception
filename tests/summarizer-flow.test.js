import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { NOTIFY_EVENTS, MEMORY_MODES, defaultSettings } from '../src/foundation/constants.js';
import { resolveCallProfile } from '../src/core/call-profile.js';
import { buildPassageFromRangeWithStats } from '../src/core/chatutils.js';
import { processSummarizerResponse } from '../src/core/summarizer-output.js';
import {
    installBrowserRuntimeStub,
    installSummaryContext,
    makeMessage,
    makeNotifyRecorder,
    makeSummarySettings,
    installOverflowingStore,
    makeForegroundGate,
    makeSummaryStore,
    makeUsageLedger,
    cacheSettings,
} from './test-helpers.js';
import { drainPromotionOverflow } from '../src/core/summarizer-promotion.js';
import {
    prepareSummaryCycle,
    runElasticAutoCycle,
    deriveManualRunOutcome,
} from '../src/core/summarizer-engine.js';
import {
    buildLayer0RetryTighteningLine,
    buildRepairDiagnostics,
    buildStructuralRepairFeedback,
    countSentences,
    formatRepairDiagnostics,
    getReductionGuidance,
    resolveL0RetryBaseCap,
    resolveLayer0RetryCap,
} from '../src/core/repair-diagnostics.js';
import { computeSentenceCap, LAYER_HARD_MAX_RATIO } from '../src/core/token-budget.js';
import { SummarizerQueue } from '../src/core/summarizer-queue.js';
import {
    evaluateStaleCacheAdvice,
    getMessageTimestampMs,
    isProviderCacheMode,
} from '../src/core/cache-staleness.js';
import {
    buildCompressionLimits,
    buildCompressionPayloadFragments,
    buildLayer0SizeRepairFeedback,
    getLayer0SummaryTokenBounds,
    getLayer0SummaryTokenTarget,
    validateLayer0OutputSize,
} from '../src/core/layer0-compression.js';
import {
    getPromotionSummaryTokenHardMax,
    getPromotionSummaryTokenTarget,
} from '../src/core/promotion-planner.js';
import {
    addBudgetStats,
    countMessageTokens,
    countTextTokens,
    createBudgetStats,
    formatCompactTokenCount,
    formatTokenCount,
    formatTokenValue,
    removeMessageTokenCaches,
} from '../src/core/token-count.js';

const usageLedger = await makeUsageLedger();

describe('summarizer-output', () => {
    const SCENE_TIME_LINE = 'current_date_time: 2024-05-04 09 Sat';

    /**
     * Drive the whole Output Hygiene chain through the public seam with no host
     * context installed. `SillyTavern` is undefined, so any settings-store read
     * would throw before the response could be classified; the frozen call profile
     * must carry every policy input.
     */
    async function processRaw(raw, settingsOverrides = {}, notify, metadata = {}) {
        vi.stubGlobal('SillyTavern', undefined);
        const profile = resolveCallProfile(makeSummarySettings(settingsOverrides), {
            kind: 'layer0',
            ...metadata,
        });
        return processSummarizerResponse(raw, profile, notify);
    }

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    describe('summarizer output hygiene', () => {
        describe('cleaning', () => {
            it('cleans and accepts a response without reading the settings store', async () => {
                const raw = `<narrative>\nMira crossed the flooded bridge before dawn.\n</narrative>\n${SCENE_TIME_LINE}`;

                const result = await processRaw(raw);

                expect(result.status).toBe('success');
                expect(result.text).toBe(raw);
                expect(result.error).toBeNull();
            });

            it('strips a leading think region before header normalization', async () => {
                const raw =
                    '<think>\n[NARRATIVE]\nInternal plan.' +
                    `<narrative>\nMira crossed the flooded bridge.\n</narrative>\n${SCENE_TIME_LINE}`;

                const result = await processRaw(raw);

                expect(result.status).toBe('success');
                expect(result.text).toBe(
                    `<narrative>\nMira crossed the flooded bridge.\n</narrative>\n${SCENE_TIME_LINE}`,
                );
                expect(result.text).not.toContain('Internal plan');
                expect(result.text).not.toContain('NARRATIVE');
            });

            it('normalizes a legacy line-start header before configured strip patterns', async () => {
                const raw = `[NARRATIVE]\nMira crossed the flooded bridge.\n[/NARRATIVE]\n${SCENE_TIME_LINE}`;

                const result = await processRaw(raw, {
                    stripPatterns: ['[NARRATIVE]', '[/NARRATIVE]'],
                });

                expect(result.status).toBe('success');
                expect(result.text).toContain('<narrative>');
                expect(result.text).toContain('</narrative>');
                expect(result.text).not.toContain('[NARRATIVE]');
            });

            it.each([
                ['<thinking>', '</thinking>'],
                ['<|channel>thought', '<channel|>'],
            ])('removes %s reasoning before stripping delimiters', async (open, close) => {
                const answer = `<narrative>\nMira crossed the flooded bridge.\n</narrative>\n${SCENE_TIME_LINE}`;
                const result = await processRaw(
                    `${open}Internal reasoning.${close}<output>${answer}</output>`,
                );

                expect(result.status).toBe('success');
                expect(result.text).toBe(answer);
            });

            it('strips a configured marker inside the body', async () => {
                const raw = `<narrative>\nMira crossed the bridge.[NOISE]The town slept.\n</narrative>\n${SCENE_TIME_LINE}`;

                const result = await processRaw(raw, { stripPatterns: ['[NOISE]'] });

                expect(result.status).toBe('success');
                expect(result.text).toBe(
                    `<narrative>\nMira crossed the bridge.The town slept.\n</narrative>\n${SCENE_TIME_LINE}`,
                );
            });

            it('collapses whitespace runs last and trims the result', async () => {
                const raw = `<narrative>\nMira crossed.\n\n\n\nThe town slept.\n</narrative>\n\n\n${SCENE_TIME_LINE}`;

                const result = await processRaw(raw);

                expect(result.status).toBe('success');
                expect(result.text).toBe(
                    `<narrative>\nMira crossed.\nThe town slept.\n</narrative>\n${SCENE_TIME_LINE}`,
                );
            });
        });

        describe('refusals', () => {
            it('keeps a declined marker on the Refusal Guard path', async () => {
                const result = await processRaw('<declined>explicit sexual content</declined>');

                expect(result.status).toBe('integrity-rejected');
                expect(result.error.retryable).toBe(true);
                expect(result.error.message).toContain(
                    'declined the summarization task: explicit sexual content',
                );
            });

            it('rejects a lexical refusal in the narrative body', async () => {
                const result = await processRaw(
                    "<narrative>\nI can't summarize this passage.\n</narrative>",
                );

                expect(result.status).toBe('integrity-rejected');
                expect(result.error.retryable).toBe(true);
                expect(result.error.message).toContain('refusal pattern');
            });

            it('lets an integrity failure win over a size failure', async () => {
                const body =
                    "I can't summarize this passage. " +
                    'The caravan moved through the valley. '.repeat(120);
                const raw = `<narrative>\n${body}\n</narrative>\n${SCENE_TIME_LINE}`;

                const result = await processRaw(raw, { layer0SummaryTokenTarget: 80 });

                expect(result.status).toBe('integrity-rejected');
                expect(result.error.retryable).toBe(true);
                expect(result.error.message).toContain('refusal pattern');
            });

            it('size-rejects a structurally valid but oversized body', async () => {
                const body =
                    'The caravan moved through the valley and the river ran beside it. '.repeat(60);
                const raw = `<narrative>\n${body.trim()}\n</narrative>\n${SCENE_TIME_LINE}`;

                const result = await processRaw(raw, { layer0SummaryTokenTarget: 80 });

                expect(result.status).toBe('size-rejected');
                expect(result.error.retryable).toBe(true);
            });

            it('keeps the cleaned text on a pre-existing rejection path', async () => {
                const result = await processRaw(
                    'The party rested at the inn before the crossing.[DROP]',
                    { stripPatterns: ['[DROP]'] },
                );

                expect(result.status).toBe('integrity-rejected');
                expect(result.error.retryable).toBe(true);
                expect(result.text).toBe('The party rested at the inn before the crossing.');
            });
        });
    });

    /**
     * A failed attempt must keep what the LLM actually returned: the attempt log
     * renders `cleanedResult`, and every rejection path funnels its text through
     * `processSummarizerResponse`.
     */
    describe('summarizer output rejection', () => {
        it('keeps the cleaned LLM output on an integrity rejection', async () => {
            const raw = 'The party rested at the inn before the crossing.';
            const result = await processRaw(raw);

            expect(result.status).toBe('integrity-rejected');
            expect(result.error.retryable).toBe(true);
            expect(result.text).toBe(raw);
            expect(typeof result.repairFeedback).toBe('string');
            expect(result.repairFeedback.length).toBeGreaterThan(0);
            expect(result.repairFeedback).toContain('<narrative>');
            expect(result.repairFeedback).toContain('current_date_time:');
            for (const line of result.repairFeedback.split('\n').filter(Boolean)) {
                expect(line).toContain(':');
            }
        });

        it('reports an empty response without text', async () => {
            const result = await processRaw('   \n  ');

            expect(result.status).toBe('empty');
            expect(result.text).toBe('');
        });

        it('names the exact missing structural envelope', async () => {
            const result = await processRaw('location: dock');

            expect(result.status).toBe('integrity-rejected');
            expect(result.error.message).toContain('missing <narrative> envelope');
        });

        it('rejects prose after the narrative close tag', async () => {
            const result = await processRaw(
                '<narrative>Scene.</narrative>\nWhy I cannot summarize this: reasons.',
            );

            expect(result.status).toBe('integrity-rejected');
            expect(result.error.message).toContain('prose after </narrative>');
        });

        it('rejects a duplicate narrative close tag', async () => {
            const result = await processRaw('<narrative>Scene.</narrative>\n</narrative>');

            expect(result.status).toBe('integrity-rejected');
            expect(result.error.message).toContain('duplicate </narrative>');
        });

        it('rejects prose before the narrative open tag', async () => {
            const result = await processRaw(
                'I cannot summarize this passage.\n<narrative>Scene.</narrative>',
            );

            expect(result.status).toBe('integrity-rejected');
            expect(result.error.message).toContain('missing <narrative> envelope');
        });

        it('rejects an empty narrative body', async () => {
            const result = await processRaw(
                '<narrative></narrative>\ncurrent_date_time: 2024-07-04 16 Thu',
            );

            expect(result.status).toBe('integrity-rejected');
            expect(result.error.message).toContain('empty <narrative> body');
        });

        it('accepts a well-formed envelope with scene time', async () => {
            const raw =
                '<narrative>\nScene one. Scene two.\n</narrative>\ncurrent_date_time: 2024-07-04 16 Thu';

            const result = await processRaw(raw);

            expect(result.status).toBe('success');
            expect(result.error).toBeNull();
            expect(result.text).toBe(raw);
        });

        it('accepts multi-line prose inside the envelope', async () => {
            const result = await processRaw('<narrative>\nScene one.\nScene two.\n</narrative>');

            expect(result.status).toBe('success');
        });

        it('keeps in-story first-person dialogue inert in the narrative body', async () => {
            const result = await processRaw(
                '<narrative>She ruled that a brother never wakes a sleeping sister, and he owed her desserts twice a week.</narrative>',
            );

            expect(result.status).toBe('success');
        });

        it('rejects a meta-describing body that names none of the passage names', async () => {
            const result = await processRaw(
                '<narrative>The passage contains several scenes of the two characters talking and shopping together.</narrative>',
                {},
                undefined,
                {
                    passageNames: 'Quipsy, Vova',
                    sourceTokensBefore: 2000,
                },
            );

            expect(result.status).toBe('integrity-rejected');
            expect(result.error.retryable).toBe(true);
            expect(result.error.message).toContain('names none of the passage names');
        });

        it('accepts a real summary that names a passage character on a substantial source', async () => {
            const result = await processRaw(
                '<narrative>' +
                    'Quipsy moved in while the parents were away and claimed the room across from his at once. ' +
                    'Vova won her over with vegetables and a juicer bought before she even arrived, and she admitted ' +
                    'she never eats meat and cannot stand its smell. They struck a deal over desserts and shopping ' +
                    'trips, and Mom approvingly texted about the mall visit later that same afternoon. ' +
                    '</narrative>',
                {},
                undefined,
                {
                    passageNames: 'Quipsy, Vova',
                    sourceTokensBefore: 2000,
                },
            );

            expect(result.status).toBe('success');
        });

        it('skips the shape signal on a small source', async () => {
            const result = await processRaw(
                '<narrative>The passage contains several scenes of the two characters talking and shopping together.</narrative>',
                {},
                undefined,
                {
                    passageNames: 'Quipsy, Vova',
                    sourceTokensBefore: 100,
                },
            );

            expect(result.status).toBe('success');
        });
    });

    /**
     * The summarizer output module emits structured notify events (ADR-0019) instead
     * of calling the notification library. The entry adapter renders the language-mix
     * retry warning.
     */
    describe('summarizer output notify', () => {
        it('keeps the cleaned output and emits one language-mix event on a CN-policy rejection', async () => {
            const { toastr } = installBrowserRuntimeStub();
            const recorder = makeNotifyRecorder();
            const raw = '这是一段用于测试的中文摘要文本';

            const result = await processRaw(raw, { stripChineseIdeographs: true }, recorder);

            expect(result.status).toBe('cn-rejected');
            expect(result.text).toBe(raw);
            expect(toastr.warning).not.toHaveBeenCalled();
            expect(recorder.events).toEqual([
                {
                    type: 'transient',
                    kind: NOTIFY_EVENTS.LANGUAGE_MIX_RETRY,
                    percent: '100.0',
                },
            ]);
        });
    });

    describe('CN output direction policy', () => {
        it('rejects output above the 5% Han share of visible characters', async () => {
            const raw = 'a'.repeat(94) + '史'.repeat(6);

            const result = await processRaw(raw, { stripChineseIdeographs: true });

            expect(result.status).toBe('cn-rejected');
            expect(result.error.retryable).toBe(true);
            expect(result.error.message).toContain('5%');
            expect(result.text).toBe(raw);
        });

        it('strips output at the 5% Han share boundary', async () => {
            const raw = 'a'.repeat(95) + '史'.repeat(5);

            const result = await processRaw(raw, { stripChineseIdeographs: true });

            expect(result.status).not.toBe('cn-rejected');
            expect(result.text).toBe('a'.repeat(95));
        });

        it('strips a single Han character without a language-mix event', async () => {
            const recorder = makeNotifyRecorder();
            const raw = 'a'.repeat(99) + '史';

            const result = await processRaw(raw, { stripChineseIdeographs: true }, recorder);

            expect(result.status).not.toBe('cn-rejected');
            expect(result.text).toBe('a'.repeat(99));
            expect(recorder.events).toEqual([]);
        });

        it('replaces a Han character between letters with a separator', async () => {
            const raw = `те史НЕ ${'lorem ipsum dolor sit amet '.repeat(2)}`;

            const result = await processRaw(raw, { stripChineseIdeographs: true });

            expect(result.status).not.toBe('cn-rejected');
            expect(result.text.startsWith('те НЕ lorem')).toBe(true);
            expect(result.text).not.toContain('теНЕ');
        });

        it('folds em and horizontal-bar dashes when the CN policy is on', async () => {
            const raw = `<narrative>\nAlpha—Beta―Gamma.\n</narrative>\n${SCENE_TIME_LINE}`;

            const result = await processRaw(raw, { stripChineseIdeographs: true });

            expect(result.status).toBe('success');
            expect(result.text).toBe(
                `<narrative>\nAlpha Beta Gamma.\n</narrative>\n${SCENE_TIME_LINE}`,
            );
        });

        it('leaves dashes untouched when the CN policy is off', async () => {
            const raw = `<narrative>\nAlpha—Beta―Gamma.\n</narrative>\n${SCENE_TIME_LINE}`;

            const result = await processRaw(raw, { stripChineseIdeographs: false });

            expect(result.status).toBe('success');
            expect(result.text).toBe(raw);
        });

        it('carries a repair line naming the CN ratio on a rejection', async () => {
            const result = await processRaw('史'.repeat(20), { stripChineseIdeographs: true });

            expect(result.status).toBe('cn-rejected');
            expect(result.repairFeedback.length).toBeGreaterThan(0);
            expect(result.repairFeedback).toContain('100.0%');
            expect(result.repairFeedback).toContain('5%');
            expect(result.repairFeedback).toMatch(/Han/i);
        });
    });

    describe('Passage input direction policy', () => {
        it('keeps raw Han characters and dashes in the summarizer input passage', async () => {
            const chat = [makeMessage({ mes: 'те史НЕ — Alpha―Beta' })];
            installSummaryContext({ chat });

            const passage = await buildPassageFromRangeWithStats(chat, 0, 0);

            expect(passage.text).toContain('те史НЕ');
            expect(passage.text).toContain('—');
            expect(passage.text).toContain('―');
        });
    });
});

describe('summarizer-promotion-drain', () => {
    /** @type {import('../src/core/foreground-gate.js').ForegroundGate} */
    let gate;
    /** The dispatch stand-in; returns the outcome the real request layer would. */
    const dispatch = vi.fn();

    beforeEach(() => {
        gate = makeForegroundGate().gate;
    });

    /**
     * drainPromotionOverflow is the single owner of overflow clearing. Tests
     * drive the real module and stub the Summarizer Dispatch.
     */
    describe('drainPromotionOverflow', () => {
        afterEach(() => {
            vi.restoreAllMocks();
            dispatch.mockReset();
            delete globalThis.toastr;
        });
        function installSettledStore() {
            installSummaryContext({
                metadata: { summaryception: makeSummaryStore() },
                settings: makeSummarySettings({ memoryTokenBudget: 4000 }),
            });
        }

        it('returns completed with zero attempts when no layer overflows', async () => {
            installSettledStore();

            await expect(
                drainPromotionOverflow({ maxConsecutiveFailures: 1, gate, dispatch }),
            ).resolves.toEqual({
                status: 'completed',
                attempts: 0,
            });

            expect(dispatch).not.toHaveBeenCalled();
        });

        it('treats a floor-refused candidate as nothing to promote', async () => {
            // 21 snippets over the count quota of 20, but ~1071 tokens: promoting
            // 3 leaves ~918 tokens below the 2400 retention floor (quota 6000).
            const snippets = Array.from({ length: 21 }, (_, i) => ({
                text: 'x'.repeat(51) + i,
                sourceMessageIds: [`msg-${i}`],
            }));
            installSummaryContext({
                metadata: { summaryception: makeSummaryStore({ layers: [snippets] }) },
                settings: makeSummarySettings({ memoryTokenBudget: 10000, snippetsPerLayer: 20 }),
            });

            await expect(
                drainPromotionOverflow({ maxConsecutiveFailures: 3, gate, dispatch }),
            ).resolves.toEqual({
                status: 'completed',
                attempts: 0,
            });

            expect(dispatch).not.toHaveBeenCalled();
        });

        it('stops after one consecutive failed promotion at the auto budget', async () => {
            installOverflowingStore();
            dispatch.mockResolvedValue({ status: 'failed' });

            await expect(
                drainPromotionOverflow({ maxConsecutiveFailures: 1, gate, dispatch }),
            ).resolves.toEqual({
                status: 'failed',
                attempts: 1,
            });

            expect(dispatch).toHaveBeenCalledTimes(1);
        });

        it('tolerates three consecutive failures at the manual budget', async () => {
            installOverflowingStore();
            dispatch.mockResolvedValue({ status: 'failed' });

            await expect(
                drainPromotionOverflow({ maxConsecutiveFailures: 3, gate, dispatch }),
            ).resolves.toEqual({
                status: 'failed',
                attempts: 3,
            });

            expect(dispatch).toHaveBeenCalledTimes(3);
        });

        it('reports blocked before the first attempt when the stop guard trips', async () => {
            installOverflowingStore();
            gate.beginGeneration();

            await expect(
                drainPromotionOverflow({ maxConsecutiveFailures: 1, gate, dispatch }),
            ).resolves.toEqual({
                status: 'blocked',
                attempts: 0,
            });

            expect(dispatch).not.toHaveBeenCalled();
        });

        it('reports blocked after an attempt when the stop guard trips mid-drain', async () => {
            installOverflowingStore();
            dispatch.mockImplementation(async () => {
                gate.beginGeneration();
                return { status: 'failed' };
            });

            await expect(
                drainPromotionOverflow({ maxConsecutiveFailures: 3, gate, dispatch }),
            ).resolves.toEqual({
                status: 'blocked',
                attempts: 1,
            });

            expect(dispatch).toHaveBeenCalledTimes(1);
        });

        it('emits one structured promotion-started event and never calls toastr', async () => {
            const { toastr } = installBrowserRuntimeStub();
            const recorder = makeNotifyRecorder();
            installOverflowingStore();
            dispatch.mockResolvedValue({ status: 'failed' });

            await expect(
                drainPromotionOverflow({
                    maxConsecutiveFailures: 1,
                    notify: recorder,
                    gate,
                    dispatch,
                }),
            ).resolves.toEqual({
                status: 'failed',
                attempts: 1,
            });

            expect(toastr.info).not.toHaveBeenCalled();
            expect(recorder.events).toEqual([
                {
                    type: 'transient',
                    kind: NOTIFY_EVENTS.PROMOTION_STARTED,
                    mergedCount: 3,
                    fromLayer: 0,
                    toLayer: 1,
                },
            ]);
        });
    });
});

describe('summary-preflight', () => {
    const gate = makeForegroundGate().gate;

    describe('summary preflight', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('keeps host tool records during ordinary cycle preparation', async () => {
            vi.spyOn(globalThis.crypto, 'randomUUID')
                .mockReturnValueOnce('user-id')
                .mockReturnValueOnce('assistant-id');
            const chat = [
                makeMessage({ isUser: true, scId: undefined }),
                { ...makeMessage({ isSystem: true, scId: 'tool-id' }), extra: { type: 'tool' } },
                makeMessage({ scId: undefined }),
            ];
            const saveMetadata = vi.fn(async () => {});
            const saveChat = vi.fn(async () => {});
            const reloadCurrentChat = vi.fn(async () => {});
            const context = installSummaryContext({
                chat,
                metadata: { summaryception: makeSummaryStore() },
                saveMetadata,
                saveChat,
                reloadCurrentChat,
            });

            const prepared = await prepareSummaryCycle();

            expect(reloadCurrentChat).not.toHaveBeenCalled();
            expect(prepared.chat).toBe(context.chat);
            expect(prepared.chat.map((message) => message.sc_id)).toEqual([
                'user-id',
                'tool-id',
                'assistant-id',
            ]);
            expect(saveMetadata).toHaveBeenCalledOnce();
            expect(saveChat).toHaveBeenCalledOnce();
        });

        it('does not clear system records when the post-generation automatic cycle is idle', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'user-id' }),
                { ...makeMessage({ isSystem: true, scId: 'wi-id' }), extra: { type: 'tool' } },
                makeMessage({ scId: 'assistant-id' }),
            ];
            const saveChat = vi.fn(async () => {});
            const reloadCurrentChat = vi.fn(async () => {});
            installSummaryContext({ chat, saveChat, reloadCurrentChat });
            const queue = { setPhase: vi.fn() };

            await expect(runElasticAutoCycle(queue, { gate })).resolves.toEqual({ status: 'idle' });

            expect(chat.map((message) => message.sc_id)).toEqual([
                'user-id',
                'wi-id',
                'assistant-id',
            ]);
            expect(saveChat).not.toHaveBeenCalled();
            expect(reloadCurrentChat).not.toHaveBeenCalled();
        });

        it('does not persist when IDs and chat content are unchanged', async () => {
            const saveMetadata = vi.fn(async () => {});
            const saveChat = vi.fn(async () => {});
            installSummaryContext({
                chat: [makeMessage({ scId: 'stable-id' })],
                saveMetadata,
                saveChat,
            });

            await prepareSummaryCycle();

            expect(saveMetadata).not.toHaveBeenCalled();
            expect(saveChat).not.toHaveBeenCalled();
        });
    });
});

describe('run-outcome', () => {
    function makeTally(overrides = {}) {
        return {
            completed: 0,
            failed: 0,
            totalBatches: 0,
            aborted: false,
            blocked: false,
            failureLimitReached: false,
            ...overrides,
        };
    }

    const REACHED = { targetReached: true, promotionCompleted: true };

    describe('deriveManualRunOutcome', () => {
        it('reports idle when the run neither committed nor failed a batch', () => {
            expect(deriveManualRunOutcome(makeTally({ totalBatches: 3 }))).toEqual({
                status: 'idle',
                completed: 0,
                failed: 0,
                totalBatches: 3,
            });
        });

        it('reports blocked with zero batches when the gate closed before the run started', () => {
            expect(deriveManualRunOutcome(makeTally({ blocked: true }))).toEqual({
                status: 'blocked',
                completed: 0,
                failed: 0,
                totalBatches: 0,
            });
        });

        it('reports completed only for a reached target with no failures and a drained drain', () => {
            const tally = makeTally({ completed: 2, totalBatches: 2 });

            expect(deriveManualRunOutcome(tally, REACHED)).toEqual({
                status: 'completed',
                completed: 2,
                failed: 0,
                totalBatches: 2,
            });
        });

        it('reports partial when the target was not reached', () => {
            const tally = makeTally({ completed: 2, totalBatches: 3 });
            const facts = { targetReached: false, promotionCompleted: true };

            expect(deriveManualRunOutcome(tally, facts)).toMatchObject({
                status: 'partial',
                completed: 2,
                totalBatches: 3,
            });
        });

        it('reports partial when the target was reached but a batch failed', () => {
            const tally = makeTally({ completed: 2, failed: 1, totalBatches: 3 });

            expect(deriveManualRunOutcome(tally, REACHED).status).toBe('partial');
        });

        it('reports partial when the target was reached but the promotion drain did not finish', () => {
            const tally = makeTally({ completed: 2, totalBatches: 2 });

            expect(
                deriveManualRunOutcome(tally, { targetReached: true, promotionCompleted: false })
                    .status,
            ).toBe('partial');
        });

        it('reports failed when the run gave up on consecutive failures', () => {
            const tally = makeTally({
                completed: 2,
                failed: 3,
                totalBatches: 5,
                failureLimitReached: true,
            });

            expect(deriveManualRunOutcome(tally, REACHED)).toEqual({
                status: 'failed',
                completed: 2,
                failed: 3,
                totalBatches: 5,
            });
        });

        it('lets the Foreground Gate outrank the failure limit', () => {
            const tally = makeTally({
                completed: 1,
                failed: 3,
                totalBatches: 4,
                blocked: true,
                failureLimitReached: true,
            });

            expect(deriveManualRunOutcome(tally, REACHED).status).toBe('blocked');
        });

        it('lets an abort outrank the gate and the failure limit', () => {
            const tally = makeTally({
                completed: 1,
                failed: 3,
                totalBatches: 4,
                aborted: true,
                blocked: true,
                failureLimitReached: true,
            });

            expect(deriveManualRunOutcome(tally, REACHED).status).toBe('aborted');
        });
    });
});

describe('repair-diagnostics', () => {
    describe('buildRepairDiagnostics', () => {
        it('flags below-minimum only when minimumTokens > 0 and actual is under it', () => {
            const { sections } = buildRepairDiagnostics({
                sections: [
                    { id: 'short', actualTokens: 5, minimumTokens: 10 },
                    // minimumTokens: 0 must never trigger below-minimum.
                    { id: 'zeromin', actualTokens: 0, minimumTokens: 0 },
                ],
            });
            expect(sections[0]).toMatchObject({ violation: true, reason: 'below-minimum' });
            expect(sections[1]).toMatchObject({ violation: false, reason: '' });
        });

        it('flags above-hard-maximum only when hardMaxTokens > 0 and actual exceeds it', () => {
            const { sections } = buildRepairDiagnostics({
                sections: [
                    { id: 'long', actualTokens: 20, hardMaxTokens: 10 },
                    { id: 'ok', actualTokens: 20, hardMaxTokens: 0 },
                ],
            });
            expect(sections[0]).toMatchObject({ violation: true, reason: 'above-hard-maximum' });
            expect(sections[1]).toMatchObject({ violation: false, reason: '' });
        });

        it('collects only violating sections into violations while sections keeps all', () => {
            const diagnostics = buildRepairDiagnostics({
                sections: [
                    { id: 'short', actualTokens: 5, minimumTokens: 10 },
                    { id: 'long', actualTokens: 20, hardMaxTokens: 10 },
                    { id: 'clean', actualTokens: 8, minimumTokens: 4, hardMaxTokens: 40 },
                ],
            });
            expect(diagnostics.sections).toHaveLength(3);
            expect(diagnostics.violations.map((s) => s.id)).toEqual(['short', 'long']);
        });

        it('honors an explicit violation flag for sections with no token bounds', () => {
            const diagnostics = buildRepairDiagnostics({
                sections: [
                    {
                        id: 'parse',
                        label: 'JSON object',
                        violation: true,
                        repairInstruction: 'emit JSON only.',
                    },
                    { id: 'clean', label: 'clean' },
                ],
            });
            expect(diagnostics.violations.map((s) => s.id)).toEqual(['parse']);
            const output = formatRepairDiagnostics(diagnostics);
            expect(output).toContain('JSON object: rejected.');
            expect(output).toContain('JSON object repair: emit JSON only.');
            expect(output).not.toContain('<rejected>');
        });

        it('defaults id from id -> name -> "section" and label from label -> id -> name -> "Section"', () => {
            const { sections } = buildRepairDiagnostics({
                sections: [
                    { name: 'fromName' },
                    {},
                    { id: 'onlyId' },
                    { label: 'Nice Label', name: 'fromName' },
                ],
            });
            expect(sections[0]).toMatchObject({ id: 'fromName', label: 'fromName' });
            expect(sections[1]).toMatchObject({ id: 'section', label: 'Section' });
            expect(sections[2]).toMatchObject({ id: 'onlyId', label: 'onlyId' });
            expect(sections[3]).toMatchObject({ id: 'fromName', label: 'Nice Label' });
        });

        it('populates reductionGuidance only when tooLong and targetTokens > 0', () => {
            const { sections } = buildRepairDiagnostics({
                sections: [
                    { id: 'long', actualTokens: 200, targetTokens: 100, hardMaxTokens: 150 },
                    { id: 'longNoTarget', actualTokens: 200, targetTokens: 0, hardMaxTokens: 150 },
                    { id: 'ok', actualTokens: 50, targetTokens: 100, hardMaxTokens: 150 },
                ],
            });
            expect(sections[0].reductionGuidance).not.toBe('');
            expect(sections[1].reductionGuidance).toBe('');
            expect(sections[2].reductionGuidance).toBe('');
        });
    });

    describe('getReductionGuidance', () => {
        it.each([
            ['non-finite actual', NaN, 100],
            ['non-finite target', 100, NaN],
            ['empty actual', '', 100],
            ['actual <= 0', 0, 100],
            ['target <= 0', 100, 0],
            ['actual <= target', 100, 100],
            ['actual under target', 50, 100],
        ])('returns the no-op sentinel for %s', (_label, actual, target) => {
            expect(getReductionGuidance(actual, target)).toBe('no reduction needed');
        });

        it('returns a non-empty non-sentinel label whenever actual exceeds target', () => {
            const barelyOver = getReductionGuidance(101, 100);
            const heavilyOver = getReductionGuidance(1000, 100);
            for (const result of [barelyOver, heavilyOver]) {
                expect(typeof result).toBe('string');
                expect(result.length).toBeGreaterThan(0);
                expect(result).not.toBe('no reduction needed');
            }
        });
    });

    describe('formatRepairDiagnostics', () => {
        it('wraps the body in the shared feedback wrapper and references the scope', () => {
            const diagnostics = buildRepairDiagnostics({ scope: 'Layer 0', sections: [] });
            const output = formatRepairDiagnostics(diagnostics);
            expect(output.startsWith('<feedback>')).toBe(true);
            expect(output.trimEnd().endsWith('</feedback>')).toBe(true);
            expect(output).toContain('Layer 0');
        });

        it('appends instructions inside the wrapper before closing it', () => {
            const diagnostics = buildRepairDiagnostics({ sections: [] });
            const output = formatRepairDiagnostics(diagnostics, {
                instructions: ['rewrite: rejected sections only.'],
            });
            expect(output).toContain('rewrite: rejected sections only.\n</feedback>');
        });

        it('emits rejected blocks and repair instructions for failing sections, skipping empty text', () => {
            const diagnostics = buildRepairDiagnostics({
                sections: [
                    {
                        id: 'long',
                        label: '<narrative>',
                        actualTokens: 200,
                        hardMaxTokens: 100,
                        text: 'too much prose',
                        repairInstruction: 'cut it down',
                    },
                    { id: 'empty', actualTokens: 200, hardMaxTokens: 100, text: '   ' },
                ],
            });
            const output = formatRepairDiagnostics(diagnostics);
            expect(output).toContain('<rejected>');
            expect(output).toContain('too much prose');
            expect(output).toContain('</rejected>');
            expect(output).toContain('<narrative> repair: cut it down');
            // One failing section carries text, so exactly one body block appears.
            expect((output.match(/<rejected>/g) || []).length).toBe(1);
        });

        it('emits preserve directives and input blocks for passing sections with text or a preservation instruction', () => {
            const diagnostics = buildRepairDiagnostics({
                sections: [
                    { id: 'keep', label: '<narrative>', actualTokens: 10, text: 'keep me' },
                    {
                        id: 'note',
                        label: 'Note',
                        actualTokens: 10,
                        preservationInstruction: 'verbatim',
                    },
                ],
            });
            const output = formatRepairDiagnostics(diagnostics);
            expect(output).toContain('preserve: <narrative> unchanged.');
            expect(output).toContain('keep me');
            expect(output).toContain('preserve: Note unchanged, verbatim');
            expect((output.match(/<in>/g) || []).length).toBe(1);
        });

        it('emits the rejected draft block only when rejectedDraft is truthy and there are no violations', () => {
            const clean = buildRepairDiagnostics({
                rejectedDraft: 'whole draft',
                sections: [{ id: 'ok', actualTokens: 10 }],
            });
            expect(formatRepairDiagnostics(clean)).toContain('<rejected>\nwhole draft');

            const withViolation = buildRepairDiagnostics({
                rejectedDraft: 'whole draft',
                sections: [{ id: 'long', actualTokens: 200, hardMaxTokens: 100 }],
            });
            expect(formatRepairDiagnostics(withViolation)).not.toContain('<rejected>');
        });
    });

    describe('countSentences', () => {
        it.each([
            ['', 0],
            ['   ', 0],
            [null, 0],
        ])('returns 0 for empty input (%s)', (text, expected) => {
            expect(countSentences(text)).toBe(expected);
        });

        it('counts a single unterminated sentence as 1', () => {
            expect(countSentences('a lone fragment with no terminal mark')).toBe(1);
        });

        it('splits on terminal punctuation followed by whitespace', () => {
            expect(countSentences('One. Two! Three?')).toBe(3);
        });

        it('counts a trailing sentence with no following whitespace', () => {
            expect(countSentences('One. Two')).toBe(2);
        });
    });

    // Build a size-rejection diagnostics object via the shared contract so the
    // feedback tests track buildRepairDiagnostics rather than hand-crafted shapes.
    function makeViolation({ id, text, reason = 'above-hard-maximum' }) {
        const hardMaxTokens = reason === 'above-hard-maximum' ? 1 : 0;
        const minimumTokens = reason === 'below-minimum' ? 100 : 0;
        return buildRepairDiagnostics({
            sections: [
                {
                    id,
                    actualTokens: reason === 'below-minimum' ? 1 : 100,
                    hardMaxTokens,
                    minimumTokens,
                    text,
                },
            ],
        });
    }

    describe('buildStructuralRepairFeedback', () => {
        it('returns "" when violations is missing or not an array', () => {
            expect(buildStructuralRepairFeedback({}, {})).toBe('');
            expect(buildStructuralRepairFeedback({ violations: 'nope' }, {})).toBe('');
        });

        it('returns "" when the only violation is below-minimum (not above-hard-maximum)', () => {
            const diagnostics = makeViolation({
                id: 'narrative',
                text: 'a short beat',
                reason: 'below-minimum',
            });
            expect(buildStructuralRepairFeedback(diagnostics, {})).toBe('');
        });

        it('emits a narrative line mentioning sentences and the cap when the count exceeds it', () => {
            const sourceBudget = { layer: 'l0', targetTokens: 100 };
            const cap = computeSentenceCap('l0', 100);
            const sentences = Array.from({ length: cap + 3 }, (_v, i) => `Sentence ${i}.`).join(
                ' ',
            );
            const diagnostics = makeViolation({ id: 'narrative', text: sentences });
            const feedback = buildStructuralRepairFeedback(diagnostics, sourceBudget);
            expect(feedback).toContain(String(cap + 3));
            expect(feedback).toContain(String(cap));
            expect(feedback.toLowerCase()).toContain('sentences');
        });

        it('joins multiple actionable narrative violations with newlines', () => {
            const sourceBudget = { layer: 'l0', targetTokens: 100 };
            const narrativeCap = computeSentenceCap('l0', 100);
            const narrativeText = Array.from(
                { length: narrativeCap + 2 },
                (_v, i) => `Sentence ${i}.`,
            ).join(' ');
            const diagnostics = buildRepairDiagnostics({
                sections: [
                    { id: 'narrative', actualTokens: 100, hardMaxTokens: 1, text: narrativeText },
                    { id: 'narrative', actualTokens: 100, hardMaxTokens: 1, text: narrativeText },
                ],
            });
            const feedback = buildStructuralRepairFeedback(diagnostics, sourceBudget);
            expect(feedback.split('\n')).toHaveLength(2);
        });
    });

    describe('layer0 retry tightening', () => {
        function sentences(count) {
            return Array.from({ length: count }, (_v, i) => `Beat ${i} holds.`).join(' ');
        }

        it('schedules caps 8, 7, 6, 5 with floor for base 8', () => {
            expect([
                resolveLayer0RetryCap(8, 0),
                resolveLayer0RetryCap(8, 1),
                resolveLayer0RetryCap(8, 2),
                resolveLayer0RetryCap(8, 3),
            ]).toEqual([8, 7, 6, 5]);
            expect(resolveLayer0RetryCap(8, 4)).toBe(5);
            expect(resolveLayer0RetryCap(8, 9)).toBe(5);
        });

        it('emits a counted substitution line on retry attempts', () => {
            const line = buildLayer0RetryTighteningLine({
                attempt: 2,
                baseCap: 8,
                rejectedDraft: sentences(12),
            });

            expect(line).toContain('tighten: attempt 2');
            expect(line).toContain('write at most 6 sentences');
            expect(line).toContain('12-sentence draft -> 6-sentence rewrite');
            expect(line).toContain('cut at least 6');
        });

        it('omits the line on the first attempt or without a rejected draft', () => {
            expect(
                buildLayer0RetryTighteningLine({
                    attempt: 0,
                    baseCap: 8,
                    rejectedDraft: sentences(12),
                }),
            ).toBe('');
            expect(
                buildLayer0RetryTighteningLine({ attempt: 1, baseCap: 8, rejectedDraft: '' }),
            ).toBe('');
        });

        it('derives the base cap from the frozen profile only, skipping non-L0 calls', async () => {
            const { resolveCallProfile } = await import('../src/core/call-profile.js');
            const layer0 = resolveCallProfile(
                { layer0SummaryTokenTarget: 200 },
                { kind: 'layer0' },
            );
            expect(resolveL0RetryBaseCap(layer0)).toBe(
                computeSentenceCap('l0', layer0.policy.sizeGuard.target),
            );
            expect(
                resolveL0RetryBaseCap(
                    resolveCallProfile({ layer0SummaryTokenTarget: 200 }, { kind: 'promotion' }),
                ),
            ).toBeNull();
        });
    });
});

describe('summarizer-queue', () => {
    /** Every host dependency is injected, so the queue needs no host context. */
    function makeQueue(drainOneCycle) {
        return new SummarizerQueue({
            drainOneCycle,
            abortAllRequests: vi.fn(),
            isRequestLive: vi.fn(() => false),
            refreshUi: vi.fn(),
            withRun: usageLedger.withRun,
            yieldCycle: vi.fn(async () => {}),
        });
    }

    describe('SummarizerQueue drain loop', () => {
        it('keeps draining while cycles complete', async () => {
            let calls = 0;
            const queue = makeQueue(async () =>
                ++calls <= 2 ? { status: 'completed' } : { status: 'idle' },
            );

            await queue.request();

            expect(calls).toBe(3);
        });

        it.each([['idle'], ['blocked'], ['failed']])(
            'exits the loop when a cycle is %s',
            async (status) => {
                let calls = 0;
                const queue = makeQueue(async () => {
                    calls++;
                    return { status };
                });

                await queue.request();

                expect(calls).toBe(1);
            },
        );

        it('drops coalesced reruns after a failed cycle', async () => {
            let calls = 0;
            const queue = makeQueue(async () => {
                if (++calls === 1) {
                    queue.request(); // new work arrives mid-drain
                }
                return { status: 'failed' };
            });

            await queue.request();

            expect(calls).toBe(1);
            expect(queue.pending).toBe(false);
            expect(queue.dirty).toBe(false);
        });
    });
});

describe('cache-staleness', () => {
    const NOW = Date.parse('2026-08-22T12:00:00Z');
    const TTL_MINUTES = 30;

    const planWithQueue = (turns = 5, queuedTokens = 4000) => ({
        eligibleTurns: Array.from({ length: turns }),
        queuedTokens,
    });

    const minutesAgo = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

    describe('evaluateStaleCacheAdvice', () => {
        it('advises summarizing when the cache is stale under the prefix-cache mode', () => {
            const chat = [makeMessage({ sendDate: minutesAgo(75) })];
            const advice = evaluateStaleCacheAdvice({
                chat,
                plan: planWithQueue(),
                settings: cacheSettings({ memoryMode: MEMORY_MODES.PREFIX_CACHE }),
                now: NOW,
            });

            expect(advice).toMatchObject({
                advise: true,
                reason: 'stale',
                staleMinutes: 75,
                ttlMinutes: TTL_MINUTES,
                queuedTurns: 5,
                queuedTokens: 4000,
            });
        });

        it('withholds advice outside the cache modes', () => {
            const chat = [makeMessage({ sendDate: minutesAgo(75) })];
            const advice = evaluateStaleCacheAdvice({
                chat,
                plan: planWithQueue(),
                settings: cacheSettings({ memoryMode: MEMORY_MODES.BALANCED }),
                now: NOW,
            });

            expect(advice.advise).toBe(false);
            expect(advice.reason).toBe('cache-mode');
        });

        it('withholds advice while the queue holds fewer than the minimum summary turns', () => {
            const chat = [makeMessage({ sendDate: minutesAgo(75) })];
            const advice = evaluateStaleCacheAdvice({
                chat,
                plan: planWithQueue(2),
                settings: cacheSettings(),
                now: NOW,
            });

            expect(advice.advise).toBe(false);
            expect(advice.reason).toBe('queue-small');
        });
        it.each([0, 1499])(
            'withholds advice with %i tokens below a quarter of the queued budget',
            (queuedTokens) => {
                const chat = [makeMessage({ sendDate: minutesAgo(75) })];
                const advice = evaluateStaleCacheAdvice({
                    chat,
                    plan: planWithQueue(5, queuedTokens),
                    settings: cacheSettings(),
                    now: NOW,
                });

                expect(advice.advise).toBe(false);
                expect(advice.reason).toBe('queue-thin');
            },
        );

        it('advises once queued tokens reach exactly a quarter of the queued budget', () => {
            const chat = [makeMessage({ sendDate: minutesAgo(75) })];
            const advice = evaluateStaleCacheAdvice({
                chat,
                plan: planWithQueue(5, 1500),
                settings: cacheSettings(),
                now: NOW,
            });

            expect(advice.advise).toBe(true);
            expect(advice.reason).toBe('stale');
        });

        it('treats the TTL boundary as stale', () => {
            const fresh = evaluateStaleCacheAdvice({
                chat: [makeMessage({ sendDate: minutesAgo(29) })],
                plan: planWithQueue(),
                settings: cacheSettings(),
                now: NOW,
            });
            const stale = evaluateStaleCacheAdvice({
                chat: [makeMessage({ sendDate: minutesAgo(30) })],
                plan: planWithQueue(),
                settings: cacheSettings(),
                now: NOW,
            });

            expect(fresh).toMatchObject({ advise: false, reason: 'fresh', staleMinutes: 29 });
            expect(stale).toMatchObject({ advise: true, reason: 'stale', staleMinutes: 30 });
        });

        it('withholds advice when the last message time cannot be read', () => {
            const chat = [makeMessage({ sendDate: 'yesterday, maybe' })];
            const advice = evaluateStaleCacheAdvice({
                chat,
                plan: planWithQueue(),
                settings: cacheSettings(),
                now: NOW,
            });

            expect(advice.advise).toBe(false);
            expect(advice.reason).toBe('unknown-time');
        });

        it('reads legacy epoch-millisecond send_date values', () => {
            const chat = [makeMessage({ sendDate: String(NOW - 45 * 60_000) })];
            const advice = evaluateStaleCacheAdvice({
                chat,
                plan: planWithQueue(),
                settings: cacheSettings(),
                now: NOW,
            });

            expect(advice).toMatchObject({ advise: true, staleMinutes: 45 });
        });
    });

    describe('getMessageTimestampMs', () => {
        it('prefers send_date and falls back to generation timestamps', () => {
            const sendDate = getMessageTimestampMs({ send_date: 1000, gen_started: 2000 });
            const generated = getMessageTimestampMs({ gen_started: 3000 });
            const finished = getMessageTimestampMs({ gen_finished: 4000 });

            expect(sendDate).toBe(1000);
            expect(generated).toBe(3000);
            expect(finished).toBe(4000);
        });

        it('parses ISO strings and rejects unparseable values', () => {
            expect(getMessageTimestampMs({ send_date: '2026-08-22T12:00:00Z' })).toBe(NOW);
            expect(getMessageTimestampMs({ send_date: 'not a date' })).toBeNull();
            expect(getMessageTimestampMs({})).toBeNull();
            expect(getMessageTimestampMs(undefined)).toBeNull();
        });
    });

    describe('isProviderCacheMode', () => {
        it('treats the prefix-cache mode as provider-cached', () => {
            expect(
                isProviderCacheMode(cacheSettings({ memoryMode: MEMORY_MODES.PREFIX_CACHE })),
            ).toBe(true);
        });

        it('rejects the default mode', () => {
            expect(isProviderCacheMode(cacheSettings({ memoryMode: MEMORY_MODES.BALANCED }))).toBe(
                false,
            );
        });
    });
});

describe('layer0-compression', () => {
    describe('getLayer0SummaryTokenTarget', () => {
        it('clamps a too-large target down and a too-small one up, preserving ordering', () => {
            const tooSmall = getLayer0SummaryTokenTarget({ layer0SummaryTokenTarget: -50 });
            const valid = getLayer0SummaryTokenTarget({ layer0SummaryTokenTarget: 200 });
            const tooLarge = getLayer0SummaryTokenTarget({ layer0SummaryTokenTarget: 100000 });
            expect(tooSmall).toBeLessThanOrEqual(valid);
            expect(valid).toBeLessThanOrEqual(tooLarge);
        });

        it('rounds finite values and defaults a non-finite target', () => {
            expect(getLayer0SummaryTokenTarget({ layer0SummaryTokenTarget: 199.4 })).toBe(199);
            expect(getLayer0SummaryTokenTarget({ layer0SummaryTokenTarget: NaN })).toBe(
                defaultSettings.layer0SummaryTokenTarget,
            );
        });
    });

    describe('getLayer0SummaryTokenBounds', () => {
        it('allows compact narratives down to 50 tokens without changing the hard max', () => {
            const settings = { layer0SummaryTokenTarget: 200 };
            const bounds = getLayer0SummaryTokenBounds(settings);
            const target = getLayer0SummaryTokenTarget(settings);
            expect(bounds.target).toBe(target);
            expect(bounds.max).toBe(Math.round(target * LAYER_HARD_MAX_RATIO.l0));
            expect(bounds.min).toBeLessThan(bounds.target);
            expect(bounds.target).toBeLessThan(bounds.max);
        });
    });

    describe('getPromotionSummaryTokenTarget', () => {
        it('floors to at least 1 for a tiny targetTokens', () => {
            expect(getPromotionSummaryTokenTarget({ layerIndex: 0, targetTokens: 1 })).toBe(1);
        });
    });

    describe('getPromotionSummaryTokenHardMax', () => {
        it('yields a hard max no smaller than the target for the same inputs', () => {
            const args = { layerIndex: 0, targetTokens: 1000 };
            expect(getPromotionSummaryTokenHardMax(args)).toBeGreaterThanOrEqual(
                getPromotionSummaryTokenTarget(args),
            );
        });
    });

    describe('buildCompressionPayloadFragments', () => {
        const settings = { layer0SummaryTokenTarget: 200 };

        it('returns no fragment when the call is not a compression call', () => {
            expect(
                buildCompressionPayloadFragments(settings, resolveCallProfile(settings, {})),
            ).toBe('');
        });

        it('carries the budget hint and no sentence cap', () => {
            const fragments = buildCompressionPayloadFragments(
                settings,
                resolveCallProfile(settings, { kind: 'layer0' }),
            );

            expect(fragments).toContain('<budget>');
            expect(fragments).toContain('</budget>');
            expect(fragments).not.toMatch(/at most \d+ sentences/);
            expect(fragments).not.toContain('[STATE]');
        });

        it('references both source-range numbers when sourceRange is a [start, end] pair', () => {
            const fragments = buildCompressionPayloadFragments(
                settings,
                resolveCallProfile(settings, { kind: 'layer0', sourceRange: [12, 34] }),
            );

            expect(fragments).toContain('12');
            expect(fragments).toContain('34');
        });

        it('adds no source-range line for an absent or too-short range', () => {
            const fragments = buildCompressionPayloadFragments(
                settings,
                resolveCallProfile(settings, { kind: 'layer0', sourceRange: [5] }),
            );

            expect(fragments).not.toContain('passage range:');
        });
    });

    describe('buildCompressionLimits', () => {
        const settings = { layer0SummaryTokenTarget: 200 };

        it('returns no limit lines when the call is not a compression call', () => {
            expect(buildCompressionLimits(settings, resolveCallProfile(settings, {}))).toEqual([]);
        });

        it('states the Layer 0 sentence cap in the limits', () => {
            const limits = buildCompressionLimits(
                settings,
                resolveCallProfile(settings, { kind: 'layer0' }),
            );

            expect(limits).toHaveLength(1);
            expect(limits[0]).toMatch(/^<narrative>: write at most \d+ sentences\.$/);
        });

        it('scales the cap with the configured target', () => {
            const small = buildCompressionLimits(
                { layer0SummaryTokenTarget: 200 },
                resolveCallProfile({ layer0SummaryTokenTarget: 200 }, { kind: 'layer0' }),
            );
            const large = buildCompressionLimits(
                { layer0SummaryTokenTarget: 2000 },
                resolveCallProfile({ layer0SummaryTokenTarget: 2000 }, { kind: 'layer0' }),
            );

            expect(small[0]).not.toBe(large[0]);
        });

        it('routes promotion calls to the promotion limits and keeps the target line first', () => {
            const limits = buildCompressionLimits(
                settings,
                resolveCallProfile(settings, { kind: 'promotion', layerIndex: 1 }),
            );

            expect(limits[0]).toMatch(/^<narrative>: merge into at most \d+ sentences\./);
            expect(limits[0]).toContain('deep fold');
        });

        it('renders the promotion repair reason after the target line', () => {
            const limits = buildCompressionLimits(
                settings,
                resolveCallProfile(settings, {
                    kind: 'promotion',
                    layerIndex: 0,
                    promotionRepair: {
                        reason: 'too-long',
                        outputTokens: 900,
                        hardMaxTokens: 300,
                        targetTokens: 200,
                        rejectedSummary: 'One long sentence about the scene replay.',
                    },
                }),
            );

            const repairIndex = limits.findIndex((line) => line.startsWith('repair:'));
            expect(repairIndex).toBeGreaterThan(0);
            expect(limits[0]).toMatch(/^<narrative>: merge into at most/);
        });
    });

    describe('buildLayer0SizeRepairFeedback', () => {
        const bounds = { target: 200, min: 80, max: 300 };

        it('builds diagnostics from bounds and wraps them with the L0 repair wrapper and footer directive', () => {
            const output = buildLayer0SizeRepairFeedback({
                reason: 'too-long',
                outputTokens: 500,
                bounds,
            });
            expect(output).toContain('<feedback>');
            expect(output).toContain('</feedback>');
            expect(output).toContain('<narrative>');
            // The repair ask names the narrative section only, so no state
            // section may appear in the feedback.
            expect(output).not.toContain('[STATE]');
        });

        it('flags the narrative below-minimum when reason is too-short', () => {
            const output = buildLayer0SizeRepairFeedback({
                reason: 'too-short',
                outputTokens: 10,
                bounds,
            });
            // The synthesized narrative section carries no text, so it appears as a
            // rejection header line rather than a <rejected> body block.
            expect(output).toContain('<narrative>: rejected.');
            expect(output).not.toContain('<rejected>');
        });
    });

    describe('validateLayer0OutputSize', () => {
        it('accepts a narrative-only Layer 0 draft inside the configured size band', async () => {
            installSummaryContext({ getTokenCountAsync: async () => 100 });
            const output = [
                '<narrative>',
                'Kaelen traded the map for safe passage and left before dawn.',
                '</narrative>',
                '',
                'current_date_time: 2024-07-04 16 Thu',
            ].join('\n');

            const result = await validateLayer0OutputSize(
                output,
                resolveCallProfile(defaultSettings, { kind: 'layer0' }),
            );

            expect(result.valid).toBe(true);
            expect(result.error).toBeNull();
            expect(result.repairFeedback).toBe('');
        });

        it('rejects an oversized Layer 0 draft with violations and non-empty repair feedback', async () => {
            installSummaryContext({ getTokenCountAsync: async () => 500 });
            const output = [
                '<narrative>',
                'Kaelen argued with the ferryman about the fare and watched the storm roll in.',
                '</narrative>',
            ].join('\n');

            const result = await validateLayer0OutputSize(
                output,
                resolveCallProfile(defaultSettings, { kind: 'layer0' }),
            );

            expect(result.valid).toBe(false);
            expect(result.error).toBeInstanceOf(Error);
            expect(result.diagnostics.violations.length).toBeGreaterThan(0);
            expect(result.repairFeedback.length).toBeGreaterThan(0);
        });

        it('passes a draft through untouched when the call is not a Layer 0 size-guard call', async () => {
            installSummaryContext({ getTokenCountAsync: async () => 500 });

            const result = await validateLayer0OutputSize(
                '<narrative>\nAny narrative-only draft\n</narrative>',
                resolveCallProfile(defaultSettings, { kind: 'promotion' }),
            );

            expect(result).toEqual({ valid: true, error: null, repairFeedback: '' });
        });
    });
});

describe('token-count', () => {
    describe('createBudgetStats', () => {
        it('returns an all-zero stats object with estimate flags false', () => {
            expect(createBudgetStats()).toEqual({
                rawTokens: 0,
                finalTokens: 0,
                savedTokens: 0,
                rawTokensEstimated: false,
                finalTokensEstimated: false,
                savedTokensEstimated: false,
                changedMessageCount: 0,
            });
        });
    });

    describe('addBudgetStats', () => {
        it('derives savedTokens as rawTokens - finalTokens', () => {
            const stats = createBudgetStats();
            addBudgetStats(stats, {
                rawTokens: 100,
                finalTokens: 40,
                rawTokensEstimated: false,
                finalTokensEstimated: false,
                changed: false,
            });
            expect(stats.rawTokens).toBe(100);
            expect(stats.finalTokens).toBe(40);
            expect(stats.savedTokens).toBe(60);
        });

        it('propagates estimate flags via OR and keeps them true once set', () => {
            const stats = createBudgetStats();
            addBudgetStats(stats, {
                rawTokens: 10,
                finalTokens: 10,
                rawTokensEstimated: true,
                finalTokensEstimated: false,
                changed: false,
            });
            expect(stats.rawTokensEstimated).toBe(true);
            expect(stats.savedTokensEstimated).toBe(true);
            addBudgetStats(stats, {
                rawTokens: 5,
                finalTokens: 5,
                rawTokensEstimated: false,
                finalTokensEstimated: false,
                changed: false,
            });
            expect(stats.rawTokensEstimated).toBe(true);
        });

        it('increments changedMessageCount only when counted.changed is truthy', () => {
            const stats = createBudgetStats();
            addBudgetStats(stats, { rawTokens: 1, finalTokens: 1, changed: false });
            addBudgetStats(stats, { rawTokens: 1, finalTokens: 1, changed: true });
            addBudgetStats(stats, { rawTokens: 1, finalTokens: 1, changed: true });
            expect(stats.changedMessageCount).toBe(2);
        });
    });

    describe('formatCompactTokenCount', () => {
        it.each([
            [999, '999'],
            [1000, '1k'],
            // Floors toward zero rather than rounding: 1500 -> '1k', not '2k'.
            [1500, '1k'],
            [-1500, '-1k'],
        ])('formats %s as %s', (input, expected) => {
            expect(formatCompactTokenCount(input)).toBe(expected);
        });

        it.each([[NaN], ['x'], [Infinity]])('returns "?" for non-finite input (%s)', (input) => {
            expect(formatCompactTokenCount(input)).toBe('?');
        });
    });

    describe('formatTokenValue', () => {
        it('prefixes "~" only when estimated is true', () => {
            expect(formatTokenValue(1500, true)).toBe('~1k');
            expect(formatTokenValue(1500, false)).toBe('1k');
        });

        it('returns "?" for a non-finite count', () => {
            expect(formatTokenValue(NaN)).toBe('?');
        });
    });

    describe('formatTokenCount', () => {
        it('returns "?" for null or a non-finite count', () => {
            expect(formatTokenCount(null)).toBe('?');
            expect(formatTokenCount({ count: NaN })).toBe('?');
        });

        it('formats an exact count without a tilde and an estimated one with a tilde', () => {
            expect(formatTokenCount({ count: 1500, estimated: false })).toBe('1k');
            expect(formatTokenCount({ count: 1500, estimated: true })).toBe('~1k');
        });
    });

    describe('countTextTokens', () => {
        it('returns the tokenizer count as exact when it is finite', async () => {
            installSummaryContext({ getTokenCountAsync: async () => 42 });
            expect(await countTextTokens('anything')).toEqual({ count: 42, estimated: false });
        });

        it.each([
            ['null tokenizer result', async () => null],
            ['non-finite tokenizer result', async () => NaN],
            [
                'throwing tokenizer',
                async () => {
                    throw new Error('tokenizer offline');
                },
            ],
        ])('falls back to an estimate when the tokenizer yields %s', async (_label, stub) => {
            installSummaryContext({ getTokenCountAsync: stub });
            // 40-char string -> ceil(40 / 4) = 10.
            const result = await countTextTokens('x'.repeat(40));
            expect(result).toEqual({ count: 10, estimated: true });
        });

        it('estimates empty text as 0 and a single char as 1', async () => {
            installSummaryContext({ getTokenCountAsync: async () => null });
            expect(await countTextTokens('')).toEqual({ count: 0, estimated: true });
            expect(await countTextTokens('a')).toEqual({ count: 1, estimated: true });
        });

        it('coerces null/undefined text to an empty string (estimated 0)', async () => {
            installSummaryContext({ getTokenCountAsync: async () => null });
            expect(await countTextTokens(null)).toEqual({ count: 0, estimated: true });
            expect(await countTextTokens(undefined)).toEqual({ count: 0, estimated: true });
        });
    });

    describe('countMessageTokens', () => {
        it('caches on the message and short-circuits a repeat call with the same lines', async () => {
            const getTokenCountAsync = vi.fn(async (text) => String(text).length);
            installSummaryContext({ getTokenCountAsync });
            const message = makeMessage();

            const first = await countMessageTokens(message, 'hello', 'hello');
            expect(message.extra.sc_token_count).toBeTruthy();
            const callsAfterFirst = getTokenCountAsync.mock.calls.length;

            const second = await countMessageTokens(message, 'hello', 'hello');
            expect(getTokenCountAsync.mock.calls.length).toBe(callsAfterFirst);
            expect(second).toEqual(first);
        });

        it('recomputes when raw and final lines differ', async () => {
            const getTokenCountAsync = vi.fn(async (text) => String(text).length);
            installSummaryContext({ getTokenCountAsync });
            const message = makeMessage();

            // The identical-lines call counts once (cache test owns the repeat
            // contract); differing raw/final lines each hit the tokenizer.
            await countMessageTokens(message, 'hello', 'hello');
            await countMessageTokens(message, 'raw line', 'final line');
            expect(getTokenCountAsync).toHaveBeenCalledTimes(3);
        });
    });

    describe('removeMessageTokenCaches', () => {
        it('drops the cache entry from every message and keeps the rest of the extras', () => {
            const first = makeMessage();
            const second = makeMessage();
            first.extra = {
                sc_token_count: { textLength: 5, rawTokens: 5, finalTokens: 5 },
                api: 'keep',
            };
            second.extra = { sc_token_count: { textLength: 7, rawTokens: 7, finalTokens: 7 } };

            removeMessageTokenCaches([first, null, second]);

            expect(first.extra).toEqual({ api: 'keep' });
            expect(second.extra).toEqual({});
            expect(() => removeMessageTokenCaches('not-chat')).not.toThrow();
        });

        it('lets the tokenizer rebuild the entry on the next count', async () => {
            installSummaryContext({
                getTokenCountAsync: vi.fn(async (text) => String(text).length),
            });
            const message = makeMessage();
            await countMessageTokens(message, 'hello', 'hello');

            removeMessageTokenCaches([message]);
            expect(message.extra.sc_token_count).toBeUndefined();

            await countMessageTokens(message, 'hello', 'hello');
            expect(message.extra.sc_token_count).toBeTruthy();
        });
    });
});

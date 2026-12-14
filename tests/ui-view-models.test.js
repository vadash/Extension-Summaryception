import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ELASTIC_STRATEGIES } from '../src/core/summarizer-engine.js';
import {
    manualRunView,
    showStaleCacheAdvice,
    createToastrNotifyAdapter,
    pauseMemoryToastForGeneration,
} from '../src/entry/ui-dialogs.js';
import {
    makeToastrMock,
    installSummaryContext,
    makeMessages,
    makeMemoryInjectionWriter,
    makeSizedChat,
    makeSummaryStore,
    messageLineTokens,
    windowSettings,
    installBrowserRuntimeStub,
} from './test-helpers.js';
import {
    MEMORY_MODES,
    defaultSettings,
    BATCH_PROGRESS,
    TOAST_TITLE,
} from '../src/foundation/constants.js';
import { buildInjection, measureInjection } from '../src/core/memory-injection.js';
import { describeAutoWork } from '../src/core/summarization-routes.js';
import {
    buildAutoWorkBudgetParts,
    buildBacklogSplitModel,
    buildContextBudgetViewModel,
    buildEnabledContentModel,
    buildMicroficheReasonModel,
    buildTriggerGaugeModel,
    formatBudgetTokenLabel,
    getContextColorClass,
} from '../src/entry/ui-view-models.js';
import { formatTokenValue } from '../src/core/token-count.js';

describe('ui-dialogs', () => {
    describe('showStaleCacheAdvice', () => {
        const advice = {
            advise: true,
            reason: 'stale',
            staleMinutes: 75,
            ttlMinutes: 30,
            queuedTurns: 5,
            queuedTokens: 4000,
        };

        beforeEach(() => {
            globalThis.toastr = makeToastrMock();
            const storage = new Map();
            vi.stubGlobal('localStorage', {
                getItem: (key) => storage.get(key) ?? null,
                setItem: (key, value) => storage.set(key, String(value)),
            });
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
        });

        afterEach(() => {
            vi.useRealTimers();
            vi.unstubAllGlobals();
        });

        it('limits advice to once per 24 hours across reloads and queue changes', async () => {
            showStaleCacheAdvice(advice);
            expect(globalThis.toastr.info).toHaveBeenCalledTimes(1);

            vi.resetModules();
            const reloaded = await import('../src/entry/ui-dialogs.js');
            reloaded.showStaleCacheAdvice({ ...advice, queuedTurns: 8 });
            expect(globalThis.toastr.info).toHaveBeenCalledTimes(1);

            vi.setSystemTime(new Date('2026-12-15T11:59:59.999Z'));
            reloaded.showStaleCacheAdvice(advice);
            expect(globalThis.toastr.info).toHaveBeenCalledTimes(1);

            vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
            reloaded.showStaleCacheAdvice(advice);
            expect(globalThis.toastr.info).toHaveBeenCalledTimes(2);
        });
    });

    describe('manual run notices', () => {
        beforeEach(() => {
            globalThis.toastr = makeToastrMock();
        });

        it('dispatches terminal statuses to their notice severity', () => {
            const { notices } = manualRunView(ELASTIC_STRATEGIES.FORCE);
            notices.completed({ status: 'completed', completed: 2, failed: 0, totalBatches: 2 });
            notices.partial({ status: 'partial', completed: 1, failed: 1, totalBatches: 4 });
            notices.aborted({ status: 'aborted', completed: 1, failed: 0, totalBatches: 4 });
            notices.failed({ status: 'failed', completed: 1, failed: 3, totalBatches: 4 });
            expect(globalThis.toastr.success).toHaveBeenCalledTimes(1);
            expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
            expect(globalThis.toastr.warning).toHaveBeenCalledTimes(2);
        });

        it('reports slop failure only when no batch committed', () => {
            const { notices } = manualRunView(ELASTIC_STRATEGIES.SLOP);
            notices.failed({ status: 'failed', completed: 0, failed: 1, totalBatches: 2 });
            notices.partial({ status: 'partial', completed: 1, failed: 1, totalBatches: 2 });
            expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
            expect(globalThis.toastr.warning).toHaveBeenCalledTimes(1);
        });
    });
});

describe('ui-view-models', () => {
    const OFF_MODE = { mode: 'off', complexity: 'advanced', enabled: false };
    const ON_EASY = { mode: 'on', complexity: 'easy', enabled: true };
    const ON_ADVANCED = { mode: 'on', complexity: 'advanced', enabled: true };

    describe('context budget color tiers', () => {
        it('keeps counts at or below a threshold in the tier below it', () => {
            expect(getContextColorClass(23999)).toBe('sc-ctx-safe');
            expect(getContextColorClass(24000)).toBe('sc-ctx-safe');
            expect(getContextColorClass(32000)).toBe('sc-ctx-warn');
            expect(getContextColorClass(48000)).toBe('sc-ctx-caution');
        });

        it('crosses into the next tier only strictly above each threshold', () => {
            expect(getContextColorClass(24001)).toBe('sc-ctx-warn');
            expect(getContextColorClass(32001)).toBe('sc-ctx-caution');
            expect(getContextColorClass(48001)).toBe('sc-ctx-danger');
            expect(getContextColorClass(50000)).toBe('sc-ctx-danger');
        });
    });

    describe('budget token labels', () => {
        it('ceil-normalizes counts and compacts them into k notation', () => {
            expect(formatBudgetTokenLabel(999)).toBe('999');
            expect(formatBudgetTokenLabel(4321.2)).toBe('4k');
            expect(formatBudgetTokenLabel(16000)).toBe('16k');
        });

        it('marks estimated counts with a tilde and normalizes unusable counts to zero', () => {
            expect(formatBudgetTokenLabel(500, true)).toBe('~500');
            expect(formatBudgetTokenLabel(-50.5)).toBe('0');
            expect(formatBudgetTokenLabel(undefined)).toBe('0');
        });
    });

    describe('context budget view model', () => {
        it('includes the preserved token category in memory overage', async () => {
            const chat = makeMessages(1);
            installSummaryContext({ chat });
            const injection = buildInjection([], { injectionTemplate: '{{summary}}' }, null, {
                chat,
                preservedMessages: [
                    { id: 'message-0', text: 'Assistant: exact preserved body', handedOff: true },
                ],
            });
            const usage = await measureInjection(injection);

            const view = buildContextBudgetViewModel({
                budget: usage.total.count - 1,
                verbatim: { label: 'Live Chat', kind: 'verbatim', count: 0, estimated: false },
                layers: usage.parts,
            });

            expect(view.used).toBe(usage.total.count);
            expect(view.overage).toBe(1);
            expect(view.segments.find((segment) => segment.kind === 'preserved')?.count).toBe(
                usage.preserved.count,
            );
        });

        it('builds a plain-data model with sized segments and a free-space tail', () => {
            const view = buildContextBudgetViewModel({
                budget: 16000,
                verbatim: { label: 'Live Chat', kind: 'verbatim', count: 2000, estimated: false },
                layers: [{ label: 'Layer 0', kind: 'memory', count: 3000, estimated: true }],
            });

            expect(view).toEqual({
                budget: 16000,
                used: 5000,
                overage: 0,
                denominator: 16000,
                totalLabel: '~5k / 16k',
                marker: null,
                segments: [
                    {
                        label: 'Live Chat',
                        kind: 'verbatim',
                        count: 2000,
                        estimated: false,
                        percent: 12.5,
                        small: false,
                    },
                    {
                        label: 'Layer 0',
                        kind: 'memory',
                        count: 3000,
                        estimated: true,
                        percent: 18.75,
                        small: false,
                    },
                    {
                        label: 'Free Space',
                        kind: 'free',
                        count: 11000,
                        estimated: false,
                        percent: 68.75,
                        small: false,
                    },
                ],
            });
        });

        it('positions the trigger marker as a percent of the denominator', () => {
            const view = buildContextBudgetViewModel({
                budget: 4000,
                verbatim: { label: 'Live Chat', kind: 'verbatim', count: 1000, estimated: false },
                layers: [],
                marker: { positionTokens: 1500.4, label: 'Trigger' },
            });

            expect(view.denominator).toBe(4000);
            expect(view.marker).toEqual({ percent: 37.525, label: 'Trigger' });
        });

        it('reports overage past the budget and drops the free-space segment', () => {
            const view = buildContextBudgetViewModel({
                budget: 1000,
                verbatim: { label: 'Live Chat', kind: 'verbatim', count: 1200, estimated: false },
                layers: [],
            });

            expect(view.overage).toBe(200);
            expect(view.segments).toEqual([
                {
                    label: 'Live Chat',
                    kind: 'verbatim',
                    count: 1200,
                    estimated: false,
                    percent: 100,
                    small: false,
                },
            ]);
        });

        it('flags segments below eight percent of the bar as small', () => {
            const view = buildContextBudgetViewModel({
                budget: 16000,
                verbatim: { label: 'Live Chat', kind: 'verbatim', count: 1000, estimated: false },
                layers: [{ label: 'Deeper', kind: 'memory', count: 2000, estimated: false }],
            });

            const byLabel = Object.fromEntries(
                view.segments.map((segment) => [segment.label, segment]),
            );
            expect(byLabel['Live Chat'].percent).toBe(6.25);
            expect(byLabel['Live Chat'].small).toBe(true);
            expect(byLabel['Deeper'].percent).toBe(12.5);
            expect(byLabel['Deeper'].small).toBe(false);
        });
    });

    describe('trigger gauge model', () => {
        it('reads the trigger budget independently of queued text and image billing', () => {
            expect(
                buildTriggerGaugeModel(
                    { queuedTokens: 4321.2, queuedImageTokens: 2000, queuedEstimated: true },
                    { queuedTokenBudget: 16000 },
                ),
            ).toEqual({ triggerTokens: 16000, label: 'Summarize at Recent + Queued' });
        });

        it('treats a missing work read model as an empty queue and ceil-normalizes the budget', () => {
            expect(buildTriggerGaugeModel(null, { queuedTokenBudget: 16000.4 })).toEqual({
                triggerTokens: 16001,
                label: 'Summarize at Recent + Queued',
            });
        });
    });

    describe('billed auto work bars', () => {
        it('bills the sealed frames plus the tail text instead of the live span', async () => {
            const { work, live } = await sealRawPages();

            // Two Google frames bill 2240 tokens and hold 6958 tokens of page
            // text (two 13916-cell frames), so the bars total the frames plus the
            // surviving tail instead of the full live span.
            const billed = 2240 + (live - 6958);
            expect(work.verbatimTokens + work.queuedTokens).toBe(billed);
            expect(work.verbatimTokens + work.queuedTokens).toBeLessThan(live);
            expect(work.verbatimImageTokens).toBe(0);
            expect(work.queuedImageTokens).toBe(2240);
        });

        it('renders the image share as its own segment beside the text tail', async () => {
            const { work } = await sealRawPages();

            const parts = buildAutoWorkBudgetParts(work);
            expect(parts.queued.images).toEqual({
                label: 'Images',
                kind: 'microfiche',
                count: 2240,
                estimated: false,
            });
            expect(parts.recent.images.count).toBe(0);

            const view = buildContextBudgetViewModel({
                budget: 12057,
                verbatim: parts.queued.text,
                layers: [parts.queued.images],
            });
            const kinds = view.segments.map((segment) => segment.kind);
            expect(kinds).toEqual(expect.arrayContaining(['pending', 'microfiche']));
            expect(view.used).toBe(parts.queued.text.count + parts.queued.images.count);
        });
    });

    /**
     * Synthetic sealed plans: the reason and split builders read only the raw
     * region's cap, kept pages, over-cap flag, and page-overflow count, so the
     * cases stay independent of pagination geometry.
     * @param {{ cap: number, images: number, raw: number, overCap: boolean, overflowPages?: number }} input - Raw plan facts.
     * @returns {{ microficheRaw: { effectiveCap: number, imageTexts: string[], rawTexts: string[], overCap: boolean, overflowPages: number } }}
     */
    function rawPlan({ cap, images, raw, overCap, overflowPages = 0 }) {
        return {
            microficheRaw: {
                effectiveCap: cap,
                imageTexts: Array.from({ length: images }, (_value, index) => `page ${index}`),
                rawTexts: Array.from({ length: raw }, (_value, index) => `text ${index}`),
                overCap,
                overflowPages,
            },
        };
    }

    /**
     * @param {{ backlog?: number, billed?: number, ready?: boolean }} [input] - Read model facts.
     * @returns {import('../src/core/summarization-routes.js').AutoWorkReadModel}
     */
    function workModel({ backlog = 0, billed = 0, ready = true } = {}) {
        return {
            ready,
            backlog,
            verbatimTokens: billed,
            verbatimEstimated: false,
            verbatimImageTokens: 0,
            queuedTokens: 0,
            queuedEstimated: false,
            queuedImageTokens: 0,
        };
    }

    const REASON_SETTINGS = {
        microficheImageCap: 4,
        verbatimTokenBudget: 1000,
        queuedTokenBudget: 1000,
    };

    describe('microfiche reason model', () => {
        it.each([
            ['normal', { cap: 4, images: 2, raw: 0, overCap: false }, false],
            ['cap exceeded', { cap: 4, images: 4, raw: 3, overCap: true, overflowPages: 1 }, true],
            ['budget exceeded', { cap: 2, images: 2, raw: 1, overCap: true }, true],
        ])('requests memory work only when %s imaging is blocked', (_name, plan, memoryNext) => {
            expect(
                buildMicroficheReasonModel(
                    workModel({ billed: 500 }),
                    rawPlan(plan),
                    REASON_SETTINGS,
                ),
            ).toMatchObject({ memoryNext });
        });
    });

    describe('backlog split model', () => {
        it('splits the backlog into sealed images plus queued text', () => {
            expect(
                buildBacklogSplitModel(
                    workModel({ backlog: 10 }),
                    rawPlan({ cap: 4, images: 4, raw: 0, overCap: false }),
                ),
            ).toEqual({ backlog: 10, images: 4, text: 6 });
        });

        it('never counts more sealed images than waiting turns', () => {
            expect(
                buildBacklogSplitModel(
                    workModel({ backlog: 3 }),
                    rawPlan({ cap: 4, images: 4, raw: 0, overCap: false }),
                ),
            ).toEqual({ backlog: 3, images: 3, text: 0 });
        });

        it('reads a missing work model or raw plan as an empty split', () => {
            expect(buildBacklogSplitModel(null, null)).toEqual({ backlog: 0, images: 0, text: 0 });
            expect(
                buildBacklogSplitModel(workModel({ backlog: 5 }), { microficheRaw: null }),
            ).toEqual({
                backlog: 5,
                images: 0,
                text: 5,
            });
        });

        it('drops the split while no batch is ready', () => {
            expect(
                buildBacklogSplitModel(
                    workModel({ backlog: 5, ready: false }),
                    rawPlan({ cap: 4, images: 2, raw: 0, overCap: false }),
                ),
            ).toEqual({ backlog: 0, images: 0, text: 0 });
        });
    });

    /**
     * Seal the full Google pages from a chat that fills the raw bucket, so the
     * bars bill the frames plus the surviving tail. Lengths stay in the stub
     * tokenizer's char scale (one char counts as one token).
     * @returns {Promise<{ work: import('../src/core/summarization-routes.js').AutoWorkReadModel, live: number }>}
     */
    async function sealRawPages() {
        const chat = makeSizedChat(6, { userLength: 2000, assistantLength: 2000 });
        const live = 6 * messageLineTokens(true, 2000) + 6 * messageLineTokens(false, 2000);
        const settings = {
            ...defaultSettings,
            ...windowSettings({
                memoryMode: MEMORY_MODES.MICROFICHE,
                microficheGeometry: 'google',
                microficheCellWidth: 8,
                microficheCellHeight: 22,
                microficheFrameSize: 1568,
                microficheImageCap: 5,
                microficheKeepRaw: 0,
                microficheFrozenRawImages: true,
                verbatimTokenBudget: live / 2,
                queuedTokenBudget: live / 2,
                minSummaryTurns: 1,
            }),
        };
        const store = makeSummaryStore();
        installSummaryContext({ chat, metadata: { summaryception: store }, settings });
        const writer = makeMemoryInjectionWriter();
        writer.update();
        const sealed = writer.getSealedPlans();
        expect(sealed.microficheRaw.imageTexts).toHaveLength(2);
        return { work: await describeAutoWork(chat, store, settings, sealed), live };
    }

    describe('enabled content model', () => {
        it('shows the remembered panel while Off, with no run controls', () => {
            expect(buildEnabledContentModel(OFF_MODE, { autoPaused: false })).toEqual({
                modeLabel: 'Off',
                off: true,
                easy: false,
                stop: false,
                resume: false,
            });
        });

        it('swaps Stop for Resume while the Pause Latch is set', () => {
            expect(buildEnabledContentModel(ON_EASY, { autoPaused: true })).toMatchObject({
                stop: false,
                resume: true,
            });
            expect(buildEnabledContentModel(ON_EASY, { autoPaused: false })).toMatchObject({
                stop: true,
                resume: false,
            });
        });

        it('labels the visible panel', () => {
            expect(buildEnabledContentModel(ON_EASY, {}).modeLabel).toBe('Easy');
            expect(buildEnabledContentModel(ON_ADVANCED, {}).modeLabel).toBe('Advanced');
        });
    });
});

describe('notify-adapter', () => {
    function installTextCapture() {
        const writes = [];
        installBrowserRuntimeStub({
            $: vi.fn(() => ({
                find: () => ({ text: (value) => writes.push(String(value)) }),
            })),
        });
        return writes;
    }

    /**
     * The entry adapter maps structured notify events onto toastr (ADR-0019).
     * Tests assert notification kind, persistence, cadence, and processed/total
     * counts; wording stays unasserted.
     */
    describe('toastr notify adapter mapping', () => {
        it('opens one persistent info toast per progress handle', () => {
            const { toastr } = installBrowserRuntimeStub();
            const adapter = createToastrNotifyAdapter();

            const handle = adapter.progress({ label: 'ghost-hide', total: 4 });

            expect(toastr.info).toHaveBeenCalledTimes(1);
            const [text, title, opts] = toastr.info.mock.calls[0];
            expect(String(text)).toContain('0 / 4');
            expect(String(title)).toContain(TOAST_TITLE);
            expect(opts.timeOut).toBe(0);
            expect(opts.tapToDismiss).toBe(false);
            expect(handle).toBeTruthy();
        });

        it('renders hide progress on every processed count', () => {
            const writes = installTextCapture();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: 'ghost-hide', total: 4 });

            adapter.update(handle, { processed: 1 });
            adapter.update(handle, { processed: 2 });

            expect(writes).toHaveLength(2);
            expect(writes[1]).toContain('2 / 4');
        });

        it('throttles unhide progress to every tenth processed item', () => {
            const writes = installTextCapture();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: 'ghost-unhide', total: 12 });

            adapter.update(handle, { processed: 3 });
            expect(writes).toHaveLength(0);

            adapter.update(handle, { processed: 10 });
            expect(writes).toHaveLength(1);
            expect(writes[0]).toContain('10 / 12');
        });

        it('clears the toast handle and tolerates a null handle', () => {
            const { toastr } = installBrowserRuntimeStub();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: 'ghost-hide', total: 4 });
            const toast = toastr.info.mock.results[0].value;

            adapter.clear(handle);
            adapter.clear(null);

            expect(toastr.clear).toHaveBeenCalledTimes(1);
            expect(toastr.clear).toHaveBeenCalledWith(toast);
        });

        it('opens the batch progress as a persistent bar toast under the bare title', () => {
            const { toastr } = installBrowserRuntimeStub();
            const adapter = createToastrNotifyAdapter();

            adapter.progress({ label: BATCH_PROGRESS.MEMORY, total: 3 });

            expect(toastr.info).toHaveBeenCalledTimes(1);
            const [text, title, opts] = toastr.info.mock.calls[0];
            expect(String(title)).toBe(TOAST_TITLE);
            expect(String(text)).not.toContain('0 / 3');
            expect(opts.timeOut).toBe(0);
            expect(opts.extendedTimeOut).toBe(0);
            expect(opts.tapToDismiss).toBe(false);
            expect(opts.progressBar).toBe(true);
        });

        it('ignores processed counts for the batch progress view', () => {
            const writes = installTextCapture();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: BATCH_PROGRESS.MEMORY, total: 3 });

            adapter.update(handle, { processed: 1 });
            adapter.update(handle, { processed: 3 });

            expect(writes).toHaveLength(0);
        });

        it('closes the batch progress with a success terminal on commit', () => {
            const { toastr } = installBrowserRuntimeStub();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: BATCH_PROGRESS.MEMORY, total: 1 });
            const toast = toastr.info.mock.results[0].value;

            adapter.clear(handle, { kind: BATCH_PROGRESS.UPDATED });

            expect(toastr.clear).toHaveBeenCalledTimes(1);
            expect(toastr.clear).toHaveBeenCalledWith(toast);
            expect(toastr.success).toHaveBeenCalledTimes(1);
            expect(toastr.success.mock.calls[0][2].timeOut).toBeGreaterThan(0);
            expect(toastr.warning).not.toHaveBeenCalled();
        });

        it('closes the batch progress with a warning terminal on failure', () => {
            const { toastr } = installBrowserRuntimeStub();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: BATCH_PROGRESS.MEMORY, total: 1 });

            adapter.clear(handle, { kind: BATCH_PROGRESS.FAILED });

            expect(toastr.warning).toHaveBeenCalledTimes(1);
            expect(toastr.warning.mock.calls[0][2].timeOut).toBeGreaterThan(0);
            expect(toastr.success).not.toHaveBeenCalled();
        });

        it('ignores transient events with no entry mapping', () => {
            const { toastr } = installBrowserRuntimeStub();
            const adapter = createToastrNotifyAdapter();

            adapter.transient({ kind: 'unknown-event', count: 2 });

            expect(toastr.info).not.toHaveBeenCalled();
            expect(toastr.success).not.toHaveBeenCalled();
            expect(toastr.warning).not.toHaveBeenCalled();
            expect(toastr.error).not.toHaveBeenCalled();
        });
        // Severity, fragments, and non-persistence are the adapter contract. The
        // entry owns the exact display durations (ADR-0019).
        it.each([
            {
                event: { kind: 'run-aborted' },
                method: 'warning',
                fragments: [],
            },
            {
                event: { kind: 'run-failed', retriesExhausted: true, attempts: 3, status: 500 },
                method: 'error',
                fragments: ['3', '500'],
            },
            {
                event: {
                    kind: 'easy-guard-blocked',
                    label: 'Layer 0 batch',
                    tokens: 12345,
                    estimated: false,
                    limit: 8000,
                },
                method: 'error',
                fragments: [formatTokenValue(12345, false), formatTokenValue(8000, false)],
            },
            {
                event: { kind: 'route-cycle-wait', delayMs: 60000 },
                method: 'warning',
                fragments: [],
            },
            {
                event: { kind: 'language-mix-retry', percent: '23.4' },
                method: 'warning',
                fragments: ['23.4'],
            },
            {
                event: { kind: 'promotion-started', mergedCount: 3, fromLayer: 0, toLayer: 1 },
                method: 'info',
                fragments: ['3', 'Layer 0', 'Layer 1'],
                options: { progressBar: true },
            },
        ])(
            'maps the $event.kind transient event onto toastr.$method',
            ({ event, method, fragments, options }) => {
                const { toastr } = installBrowserRuntimeStub();
                const adapter = createToastrNotifyAdapter();

                adapter.transient(event);

                expect(toastr[method]).toHaveBeenCalledTimes(1);
                const [text, title, opts] = toastr[method].mock.calls[0];
                expect(String(title)).toContain(TOAST_TITLE);
                for (const fragment of fragments) {
                    expect(String(text)).toContain(fragment);
                }
                for (const [name, value] of Object.entries(options ?? {})) {
                    expect(opts[name]).toBe(value);
                }
                // Transient notices auto-dismiss. Only the persistent progress
                // toasts pin timeOut to zero.
                expect(opts.timeOut).toBeGreaterThan(0);
            },
        );

        it('shows retry warnings for a fixed duration that ignores the wait', () => {
            const { toastr } = installBrowserRuntimeStub();
            const adapter = createToastrNotifyAdapter();

            adapter.transient({ kind: 'retry-wait', attempt: 0, delayMs: 60000, maxRetries: 3 });
            const longWait = toastr.warning.mock.calls[0][2].timeOut;
            adapter.transient({ kind: 'retry-wait', attempt: 1, delayMs: 2000, maxRetries: 3 });
            const shortWait = toastr.warning.mock.calls[1][2].timeOut;

            expect(toastr.warning).toHaveBeenCalledTimes(2);
            expect(longWait).toBe(shortWait);
            expect(longWait).toBeLessThan(60000);
        });

        /** Like installTextCapture, but the memory toast element resolves. */
        function installPauseCapture() {
            const writes = installTextCapture();
            const toastr = globalThis.toastr;
            toastr.info.mockImplementation(() => ({}));
            return { writes, toastr };
        }

        it('rewords an open memory toast when a foreground generation pauses it', () => {
            const { writes, toastr } = installPauseCapture();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: BATCH_PROGRESS.MEMORY, total: 2 });
            const [staticText] = toastr.info.mock.calls[0];

            pauseMemoryToastForGeneration();

            expect(writes).toHaveLength(1);
            expect(writes[0]).not.toBe(String(staticText));

            adapter.clear(handle, { kind: BATCH_PROGRESS.ABORTED });
        });

        it('leaves non-memory progress toasts untouched on pause', () => {
            const { writes } = installPauseCapture();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: 'ghost-hide', total: 4 });

            pauseMemoryToastForGeneration();

            expect(writes).toHaveLength(0);

            adapter.clear(handle);
        });

        it('keeps the memory pause a no-op after the toast closes', () => {
            const { writes } = installPauseCapture();
            const adapter = createToastrNotifyAdapter();
            const handle = adapter.progress({ label: BATCH_PROGRESS.MEMORY, total: 1 });
            adapter.clear(handle, { kind: BATCH_PROGRESS.UPDATED });

            pauseMemoryToastForGeneration();

            expect(writes).toHaveLength(0);
        });
    });
});

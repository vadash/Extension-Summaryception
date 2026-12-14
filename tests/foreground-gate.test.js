import { afterEach, describe, expect, it, vi } from 'vitest';
import { installSummaryContext, makeForegroundGate } from './test-helpers.js';
import { getSettings } from '../src/foundation/settings.js';
import { pauseAutoSummarization, resumeAutoSummarization } from '../src/core/summarizer-engine.js';

describe('foreground-gate', () => {
    const { logger } = globalThis.summaryceptionFoundationMocks;

    /** promptWorkGate is the single foreground ask for prompt-affecting work. */
    describe('promptWorkGate', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('returns open when the gate is clear', async () => {
            installSummaryContext({ chat: [] });
            const { gate } = makeForegroundGate();

            await expect(gate.promptWorkGate('gate test')).resolves.toBe('open');
        });

        it('returns blocked while a foreground generation freezes prompt work', async () => {
            installSummaryContext({ chat: [] });
            const { gate } = makeForegroundGate();
            gate.beginGeneration();

            await expect(gate.promptWorkGate('gate test')).resolves.toBe('blocked');
        });

        it('returns blocked while a commit is queued behind the freeze', async () => {
            installSummaryContext({ chat: [] });
            const { gate } = makeForegroundGate();
            gate.beginGeneration();
            const commit = await gate.commitWhenSafe({
                kind: 'gate test commit',
                apply: async () => true,
            });
            expect(commit).toBe('queued');

            await expect(gate.promptWorkGate('gate test')).resolves.toBe('blocked');
        });

        it('returns blocked while a prompt effect is queued', async () => {
            installSummaryContext({ chat: [] });
            const { gate } = makeForegroundGate();
            gate.beginGeneration();
            await expect(
                gate.runEffect({ kind: 'gate test effect', apply: () => true }),
            ).resolves.toBe('queued');

            await expect(gate.promptWorkGate('gate test')).resolves.toBe('blocked');
        });

        it('recovers a stale freeze inside the ask and reopens the gate', async () => {
            // No streaming processor and no stop button, so SillyTavern is not generating.
            installSummaryContext({ chat: [] });
            let clock = 5000;
            const { gate } = makeForegroundGate({ now: () => clock });
            gate.beginGeneration();

            clock += 500; // inside the heartbeat grace window
            await expect(gate.promptWorkGate('gate test')).resolves.toBe('blocked');

            clock += 501; // past it
            await expect(gate.promptWorkGate('gate test')).resolves.toBe('open');
            await expect(gate.promptWorkGate('gate test again')).resolves.toBe('open');
        });
    });

    describe('endGeneration logging', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('logs no second line when a repeat end has nothing pending', async () => {
            installSummaryContext({ chat: [] });
            const { gate } = makeForegroundGate();
            gate.beginGeneration();
            logger.info.mockClear();

            await gate.endGeneration();
            await gate.endGeneration();

            expect(logger.info).toHaveBeenCalledTimes(1);
        });
    });

    /** The gate's collaborators arrive at construction; nothing is wired twice. */
    describe('gate wiring', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('reasserts the committed injection when a generation begins', () => {
            installSummaryContext({ chat: [] });
            const { gate, reassertInjection } = makeForegroundGate();

            gate.beginGeneration();

            expect(reassertInjection).toHaveBeenCalledTimes(1);
        });

        it('asks for a fresh pass when a commit reports itself stale', async () => {
            installSummaryContext({ chat: [] });
            const { gate, requeue } = makeForegroundGate();

            await expect(
                gate.commitWhenSafe({ kind: 'stale commit', apply: async () => false }),
            ).resolves.toBe('stale');
            expect(requeue).toHaveBeenCalledWith('stale-stale commit');
        });

        it('re-runs an effect the gate held once the freeze lifts', async () => {
            installSummaryContext({ chat: [] });
            const { gate } = makeForegroundGate();
            const applied = vi.fn(() => true);
            gate.beginGeneration();

            await expect(gate.runEffect({ kind: 'held effect', apply: applied })).resolves.toBe(
                'queued',
            );
            expect(applied).not.toHaveBeenCalled();

            await gate.endGeneration();

            expect(applied).toHaveBeenCalledTimes(1);
        });

        it('drops the freeze and both queues on reset', async () => {
            installSummaryContext({ chat: [] });
            const { gate } = makeForegroundGate();
            const applied = vi.fn(() => true);
            gate.beginGeneration();
            await gate.commitWhenSafe({ kind: 'reset commit', apply: async () => true });
            await gate.runEffect({ kind: 'reset effect', apply: applied });

            gate.reset();

            expect(gate.isFrozen()).toBe(false);
            await expect(gate.promptWorkGate('after reset')).resolves.toBe('open');
            await gate.endGeneration();
            expect(applied).not.toHaveBeenCalled();
        });
    });
});

describe('foreground-gate-heal', () => {
    describe('stale freeze heal flush', () => {
        // A summary commit queues behind an active foreground generation, and the
        // stale-freeze heal flushes it at generation end. The commit's own prompt
        // effect must land instead of staying queued forever, and the heal must
        // settle.
        it('holds prompt effects a mid-flush generation freezes and settles', async () => {
            installSummaryContext({ chat: [] });
            let clock = 5000;
            const { gate } = makeForegroundGate({ now: () => clock });
            const applied = vi.fn(() => true);

            gate.beginGeneration();
            await expect(
                gate.commitWhenSafe({
                    kind: 'heal repro commit',
                    // Mirrors commitSnippetMutation, whose apply runs a prompt
                    // effect after real async steps (ghosting commands,
                    // persistence). The boundary is load-bearing: the heal assigns
                    // staleRecoveryPromise only after its synchronous prefix
                    // suspends, and the deferral happens in the continuation.
                    apply: async () => {
                        await Promise.resolve();
                        // A generation starting mid-flush re-freezes the gate; the
                        // effect is held rather than requeued against an open gate,
                        // which is what would spin the flusher forever.
                        gate.beginGeneration();
                        return await gate.runEffect({
                            kind: 'heal repro effect',
                            apply: () => applied(),
                        });
                    },
                }),
            ).resolves.toBe('queued');

            clock += 1100; // past the heartbeat grace; no host generation is running

            let healSettled = false;
            const heal = gate.heal('heal repro').then((verdict) => {
                healSettled = true;
                return verdict;
            });

            // The flush drains through microtasks, so the bound makes a requeue
            // spin fail the test instead of hanging the worker.
            let microtasks = 0;
            try {
                const verdict = await Promise.race([
                    heal,
                    new Promise((_, reject) => {
                        const tick = () => {
                            if (healSettled) {
                                return;
                            }
                            microtasks += 1;
                            if (microtasks > 5000) {
                                reject(
                                    new Error(
                                        `heal flush requeued prompt effects for ${microtasks} microtasks without settling`,
                                    ),
                                );
                                return;
                            }
                            queueMicrotask(tick);
                        };
                        queueMicrotask(tick);
                    }),
                ]);
                expect(verdict).toBe(true);
                expect(applied).not.toHaveBeenCalled();

                // The freeze the mid-flush generation set is the one the gate re-runs
                // the held effect under.
                await gate.endGeneration();
                expect(applied).toHaveBeenCalledTimes(1);
            } finally {
                if (!healSettled) {
                    // Refreeze so a spinning flush loop exits and the worker survives.
                    gate.beginGeneration();
                }
                await heal.catch(() => {});
            }
        });

        // During the GENERATION_ENDED teardown window SillyTavern has a finished
        // stream and a hidden stop button while body[data-generating] is still
        // set, because hideStopButton emits the event before activateSendButtons
        // clears that flag. A liveness probe reading only the stream and the stop
        // button sees no generation, so it would heal a freeze the end handler is
        // about to release itself.
        it('keeps the freeze during the GENERATION_ENDED teardown window', async () => {
            installSummaryContext({ chat: [] });
            let clock = 5000;
            const { gate } = makeForegroundGate({ now: () => clock });

            gate.beginGeneration();

            // End-teardown state at emit time: stream finished, stop button
            // hidden (no stubbed DOM elements), body[data-generating] still set.
            const previousDocument = globalThis.document;
            globalThis.document = { body: { dataset: { generating: 'true' } } };
            try {
                clock += 1100;
                await expect(gate.heal('prompt mutation check')).resolves.toBe(false);
                expect(gate.isFrozen()).toBe(true);
            } finally {
                globalThis.document = previousDocument;
            }
        });
    });
});

describe('pause-latch', () => {
    /** Stub queue exposing only the surface the pause latch seam touches. */
    function makeQueue({ busy = false, request = async () => {} } = {}) {
        return {
            isBusy: vi.fn(() => busy),
            stop: vi.fn(),
            request: vi.fn(request),
        };
    }

    /**
     * One getSettings() call settles one-time settings normalization, so later
     * saveSettingsDebounced calls can only come from the code under test.
     */
    function makeDeps({ busy = false, latch = false, request } = {}) {
        const saveSettings = vi.fn();
        installSummaryContext({
            settings: { autoPaused: latch },
            saveSettingsDebounced: saveSettings,
        });
        getSettings();
        saveSettings.mockClear();
        const queue = makeQueue({ busy, request });
        return { deps: { queue }, queue, saveSettings };
    }

    describe('pauseAutoSummarization', () => {
        afterEach(() => {
            vi.clearAllMocks();
        });

        it("returns 'idle' and does nothing when nothing runs and the latch is clear", async () => {
            const { deps, queue, saveSettings } = makeDeps();

            await expect(pauseAutoSummarization(deps)).resolves.toBe('idle');

            expect(queue.stop).not.toHaveBeenCalled();
            expect(saveSettings).not.toHaveBeenCalled();
            expect(getSettings().autoPaused).toBe(false);
        });

        it("returns 'already-paused' without side effects when nothing runs and the latch is set", async () => {
            const { deps, queue, saveSettings } = makeDeps({ latch: true });

            await expect(pauseAutoSummarization(deps)).resolves.toBe('already-paused');

            expect(queue.stop).not.toHaveBeenCalled();
            expect(saveSettings).not.toHaveBeenCalled();
            expect(getSettings().autoPaused).toBe(true);
        });

        it("returns 'paused', stops once, latches, and saves when the queue is busy", async () => {
            const { deps, queue, saveSettings } = makeDeps({ busy: true });

            await expect(pauseAutoSummarization(deps)).resolves.toBe('paused');

            expect(queue.stop).toHaveBeenCalledTimes(1);
            expect(getSettings().autoPaused).toBe(true);
            expect(saveSettings).toHaveBeenCalledTimes(1);
        });
    });

    describe('resumeAutoSummarization', () => {
        afterEach(() => {
            vi.clearAllMocks();
        });

        it("returns 'not-paused' and does not kick when the latch is clear", async () => {
            const { deps, queue, saveSettings } = makeDeps();

            await expect(resumeAutoSummarization(deps)).resolves.toBe('not-paused');

            expect(queue.request).not.toHaveBeenCalled();
            expect(saveSettings).not.toHaveBeenCalled();
        });

        it("returns 'resumed', clears the latch, saves, and kicks exactly one cycle", async () => {
            const { deps, queue, saveSettings } = makeDeps({ latch: true });

            await expect(resumeAutoSummarization(deps)).resolves.toBe('resumed');

            expect(getSettings().autoPaused).toBe(false);
            expect(saveSettings).toHaveBeenCalledTimes(1);
            expect(queue.request).toHaveBeenCalledTimes(1);
        });

        it('resolves without throwing when the kicked cycle rejects', async () => {
            const { deps } = makeDeps({
                latch: true,
                request: async () => {
                    throw new Error('kick failed');
                },
            });

            await expect(resumeAutoSummarization(deps)).resolves.toBe('resumed');
        });
    });
});

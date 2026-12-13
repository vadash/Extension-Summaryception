import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ELASTIC_STRATEGIES } from '../src/core/summarizer-engine.js';
import { manualRunView, showStaleCacheAdvice } from '../src/entry/ui-dialogs.js';
import { makeToastrMock } from './test-helpers.js';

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

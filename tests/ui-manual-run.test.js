import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bindManualRunControls } from '../src/entry/ui-manual-run.js';
import { installJQueryDom, installSummaryContext, makeToastrMock } from './test-helpers.js';

const summarizerMocks = vi.hoisted(() => ({
    describeManualRun: vi.fn(),
    runManual: vi.fn(),
}));

vi.mock('../src/core/summarizer-engine.js', async (importOriginal) => ({
    ...(await importOriginal()),
    describeManualRun: summarizerMocks.describeManualRun,
    runManual: summarizerMocks.runManual,
}));

function makeIdleQueue() {
    return { isBusy: () => false, stop: vi.fn() };
}

function installManualDom() {
    const dom = installJQueryDom({
        html: '<button id="sc_force_summarize" type="button"></button>',
    });
    return { dom, button: dom.$('#sc_force_summarize') };
}

async function clickForce(button) {
    button.trigger('click');
    await vi.waitFor(() => expect(summarizerMocks.runManual).toHaveBeenCalled());
    await vi.waitFor(() => expect(button.prop('disabled')).toBe(false));
}

describe('manual run failure handling', () => {
    let dom;
    let button;

    beforeEach(() => {
        installSummaryContext();
        globalThis.toastr = makeToastrMock();
        ({ dom, button } = installManualDom());
        summarizerMocks.describeManualRun.mockResolvedValue({ ready: true, backlog: 2 });
        summarizerMocks.runManual.mockRejectedValue(new Error('provider exploded'));
        bindManualRunControls({ notify: null, manualRunnerDeps: { queue: makeIdleQueue() } });
    });

    afterEach(() => {
        dom?.cleanup();
        dom = undefined;
    });

    it('logs a failed manual run, shows an error toast, and restores the button', async () => {
        summarizerMocks.runManual.mockImplementation(async () => {
            expect(button.prop('disabled')).toBe(true);
            throw new Error('provider exploded');
        });
        await clickForce(button);

        expect(summarizerMocks.runManual).toHaveBeenCalledTimes(1);
        expect(globalThis.summaryceptionFoundationMocks.logger.error).toHaveBeenCalled();
        expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
        expect(button.prop('disabled')).toBe(false);
    });
});

describe('manual run outcome notices', () => {
    let dom;
    let button;

    beforeEach(() => {
        installSummaryContext();
        globalThis.toastr = makeToastrMock();
        ({ dom, button } = installManualDom());
        summarizerMocks.describeManualRun.mockResolvedValue({ ready: true, backlog: 2 });
        bindManualRunControls({ notify: null, manualRunnerDeps: { queue: makeIdleQueue() } });
    });

    afterEach(() => {
        dom?.cleanup();
        dom = undefined;
    });

    it('renders the notice the outcome status selects', async () => {
        summarizerMocks.runManual.mockResolvedValue({
            status: 'aborted',
            completed: 1,
            failed: 0,
            totalBatches: 4,
        });

        await clickForce(button);

        expect(globalThis.toastr.warning).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.success).not.toHaveBeenCalled();
        expect(button.prop('disabled')).toBe(false);
    });

    it('renders the idle notice from the outcome', async () => {
        summarizerMocks.runManual.mockResolvedValue({
            status: 'idle',
            completed: 0,
            failed: 0,
            totalBatches: 0,
        });

        await clickForce(button);

        expect(globalThis.toastr.info).toHaveBeenCalledTimes(2);
        expect(button.prop('disabled')).toBe(false);
    });

    it('stays silent for a status no notice maps', async () => {
        summarizerMocks.runManual.mockResolvedValue({
            status: 'unknown',
            completed: 0,
            failed: 0,
            totalBatches: 0,
        });

        await clickForce(button);

        expect(globalThis.toastr.success).not.toHaveBeenCalled();
        expect(globalThis.toastr.warning).not.toHaveBeenCalled();
        expect(globalThis.toastr.error).not.toHaveBeenCalled();
    });
});

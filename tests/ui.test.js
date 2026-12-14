import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultSettings } from '../src/foundation/constants.js';
import { estimateContextPreview } from '../src/core/token-budget.js';
import {
    bindDataSettingElements,
    bindSliderSettingPairs,
    readLines,
    syncGuardMaskMemoryControl,
    syncGuardMaskModelStatus,
} from '../src/entry/ui-bind.js';
import { getSettings } from '../src/foundation/settings.js';
import { bindUIEvents } from '../src/entry/ui-events.js';
import { syncEnabledContent } from '../src/entry/ui.js';
import { initSettingsTabs } from '../src/entry/ui-events.js';
import { updateSnippetBrowser } from '../src/entry/ui-snippets.js';
import { installJQueryDom, installSummaryContext } from './test-helpers.js';

vi.mock('../src/entry/ui.js', async (importOriginal) => ({
    ...(await importOriginal()),
    updateUI: vi.fn(),
}));

let dom;

function installDom(options) {
    dom = installJQueryDom(options);
    return dom;
}

afterEach(() => {
    dom?.cleanup();
    dom = undefined;
});

describe('enabled content chrome', () => {
    it('shows the remembered panel beside the Off banner while Off', () => {
        const { $ } = installDom({
            html: `
                <div class="sc-settings">
                    <div id="sc_off_content" style="display: none;"></div>
                    <button id="sc_stop_summarize"></button>
                </div>
            `,
        });

        syncEnabledContent({
            off: true,
            easy: false,
            stop: false,
            resume: false,
        });

        expect($('#sc_off_content').css('display')).not.toBe('none');
        expect($('.sc-settings').hasClass('sc-easy-mode')).toBe(false);
        expect($('#sc_stop_summarize').css('display')).toBe('none');
    });

    it('keeps shared settings editable across Easy, Advanced, and Off transitions', () => {
        const { $ } = installDom({
            html: `
                <div class="sc-settings">
                    <div id="sc_off_content" style="display: none;"></div>
                    <div class="sc-tab-panel"></div>
                    <details id="summaryception_connection_settings"></details>
                    <button id="sc_stop_summarize"></button>
                    <button id="sc_resume_summarize" style="display: none;"></button>
                </div>
            `,
        });
        const panel = $('.sc-tab-panel');
        const settings = $('.sc-settings');
        const connection = $('#summaryception_connection_settings');
        for (const off of [false, true]) {
            syncEnabledContent({ off, easy: true, stop: !off, resume: false });
            expect(settings.hasClass('sc-easy-mode')).toBe(true);
            expect(panel.prop('hidden')).toBe(false);
            expect(connection.prop('open')).toBe(true);
            expect($('#sc_off_content').css('display') === 'none').toBe(!off);

            syncEnabledContent({ off, easy: false, stop: false, resume: !off });
            expect(settings.hasClass('sc-easy-mode')).toBe(false);
            expect(panel.prop('hidden')).toBe(true);
            panel.addClass('active');
            syncEnabledContent({ off, easy: false, stop: false, resume: !off });
            expect(panel.prop('hidden')).toBe(false);
            expect($('#sc_resume_summarize').css('display') === 'none').toBe(off);
            panel.removeClass('active');
        }
    });
});

describe('live settings panels', () => {
    it.each([
        ['memoryTokenBudget', 24000, '24k'],
        ['verbatimTokenBudget', 20000, '20k'],
        ['queuedTokenBudget', 12000, '12k'],
    ])('updates shared %s during slider input without waiting for blur', (key, value, label) => {
        installSummaryContext({ settings: { uiMode: 'easy' } });
        const { $ } = installDom({
            html: `
                <input type="range" id="sc_memory_token_budget"
                    data-sc-slider-setting="${key}"
                    data-sc-partner-input="#sc_memory_token_budget_val"
                    min="4000" max="32000" step="1000" />
                <input type="text" id="sc_memory_token_budget_val" />
            `,
        });
        bindUIEvents({ notify: {}, gate: {}, queue: {}, manualRunnerDeps: {} });

        $('#sc_memory_token_budget').val(String(value)).trigger('input');

        expect(getSettings()[key]).toBe(value);
        expect($('#sc_memory_token_budget_val').val()).toBe(label);
    });

    it('defers snippet rows until Memory opens and skips them in Easy mode', () => {
        installSummaryContext({ settings: { uiMode: 'advanced' } });
        const { $ } = installDom({
            html: `
                <div class="sc-tab-list">
                    <button class="sc-tab-button active" type="button" data-sc-tab="status">Status</button>
                    <button class="sc-tab-button" type="button" data-sc-tab="memory">Memory</button>
                </div>
                <div class="sc-tab-panel active" data-sc-panel="status"></div>
                <div class="sc-tab-panel" data-sc-panel="memory"></div>
                <div id="sc_snippet_browser"></div>
            `,
        });
        const browser = $('#sc_snippet_browser');
        updateSnippetBrowser();
        expect(browser.children()).toHaveLength(0);
        initSettingsTabs();
        $('.sc-tab-button[data-sc-tab="memory"]').trigger('click');
        expect(browser.children().first().text()).toBe('No snippets to display.');
        browser.empty();
        installSummaryContext({ settings: { uiMode: 'easy' } });
        updateSnippetBrowser();
        expect(browser.children()).toHaveLength(0);
    });
});

describe('context limit and trigger gauge UI models', () => {
    it('builds the context preview estimates from token budgets and defaults', () => {
        expect(
            estimateContextPreview({
                memoryTokenBudget: 10000,
                verbatimTokenBudget: 16000,
                queuedTokenBudget: 32000,
            }),
        ).toEqual({
            rawChatMin: 16000,
            rawChatMax: 48000,
            mainMin: 26000,
            mainMax: 58000,
            l0Typical: 28000,
            l0Max: 36000,
            l1Total: 6840,
        });
    });
});

describe('data-attr setting binding engine', () => {
    beforeEach(() => {
        installSummaryContext({ settings: { debugMode: false, stripPatterns: [] } });
    });

    it('reads textarea content as trimmed non-empty lines', () => {
        expect(readLines({ val: () => '  foo\n\n  bar \n   \nbaz' })).toEqual([
            'foo',
            'bar',
            'baz',
        ]);
        expect(readLines({ val: () => '' })).toEqual([]);
    });

    it('binds checkbox settings from data attributes on change and syncs at bind time', () => {
        const { $ } = installDom({
            html: '<input type="checkbox" id="sc_debug_mode" data-sc-setting="debugMode" />',
        });

        bindDataSettingElements('#sc_debug_mode', { eventName: 'change' });

        expect($('#sc_debug_mode').prop('checked')).toBe(false);
        $('#sc_debug_mode').trigger('input');
        expect(getSettings().debugMode).toBe(false);
        $('#sc_debug_mode').prop('checked', true).trigger('change');
        expect(getSettings().debugMode).toBe(true);
    });

    it('binds lines and plain string settings from their declared data types', () => {
        const { $ } = installDom({
            html: `
                <textarea id="sc_strip_patterns" data-sc-setting="stripPatterns" data-sc-type="lines"></textarea>
                <input id="sc_custom_memory_position" data-sc-setting="customMemoryPosition" />
            `,
        });
        const afterSave = vi.fn();

        bindDataSettingElements('#sc_strip_patterns, #sc_custom_memory_position', {
            eventName: 'change',
            afterSave,
        });

        $('#sc_strip_patterns').val('  foo\n\nbar ').trigger('change');
        $('#sc_custom_memory_position').val('in_prompt').trigger('change');
        expect(getSettings().stripPatterns).toEqual(['foo', 'bar']);
        expect(getSettings().customMemoryPosition).toBe('in_prompt');
        expect(afterSave).toHaveBeenCalledTimes(2);
    });

    it('clamps slider writes to SLIDER_LIMITS bounds, not the template attributes', () => {
        const { $ } = installDom({
            html: `
                <input type="range" id="sc_memory_token_budget"
                    data-sc-slider-setting="memoryTokenBudget"
                    data-sc-partner-input="#sc_memory_token_budget_val"
                    min="4000" max="16000" step="1000" />
                <input type="text" id="sc_memory_token_budget_val" />
            `,
        });

        bindSliderSettingPairs();

        $('#sc_memory_token_budget_val').val('24k').trigger('change');
        expect(getSettings().memoryTokenBudget).toBe(24000);

        $('#sc_memory_token_budget_val').val('99k').trigger('change');
        expect(getSettings().memoryTokenBudget).toBe(32000);
    });

    it('round-trips slider writes when the template attributes match the declared bounds', () => {
        const { $ } = installDom({
            html: `
                <input type="range" id="sc_memory_token_budget"
                    data-sc-slider-setting="memoryTokenBudget"
                    data-sc-partner-input="#sc_memory_token_budget_val"
                    min="4000" max="32000" step="1000" />
                <input type="text" id="sc_memory_token_budget_val" />
            `,
        });

        bindSliderSettingPairs();

        $('#sc_memory_token_budget_val').val('24k').trigger('change');
        expect(getSettings().memoryTokenBudget).toBe(24000);
        expect($('#sc_memory_token_budget').val()).toBe('24000');
    });
});

describe('Guard Mask gating', () => {
    beforeEach(() => {
        installSummaryContext({ settings: { guardMask: false, guardMaskMemory: true } });
    });

    it('disables the memory mask while the main mask is off and keeps its stored value', () => {
        const { $ } = installDom({
            html: '<input type="checkbox" id="sc_guard_mask_memory" data-sc-setting="guardMaskMemory" />',
        });

        syncGuardMaskMemoryControl(false);

        expect($('#sc_guard_mask_memory').prop('disabled')).toBe(true);
        expect(getSettings().guardMaskMemory).toBe(true);
    });

    it('enables the memory mask when the main mask is on', () => {
        const { $ } = installDom({
            html: '<input type="checkbox" id="sc_guard_mask_memory" data-sc-setting="guardMaskMemory" />',
        });

        syncGuardMaskMemoryControl(true);

        expect($('#sc_guard_mask_memory').prop('disabled')).toBe(false);
    });
});

describe('Guard Mask model status indicator', () => {
    it('updates the supported verdict when the active model changes', () => {
        const { $ } = installDom({
            html: '<small id="sc_guard_mask_model_status"></small>',
        });
        const status = $('#sc_guard_mask_model_status');

        syncGuardMaskModelStatus('Claude-Sonnet-4');
        expect(status.hasClass('sc-model-supported')).toBe(true);
        expect(status.hasClass('sc-model-unsupported')).toBe(false);

        syncGuardMaskModelStatus('gpt-4o');
        expect(status.hasClass('sc-model-supported')).toBe(false);
        expect(status.hasClass('sc-model-unsupported')).toBe(true);
    });

    it('writes untrusted model names as text, never markup', () => {
        const { $ } = installDom({
            html: '<small id="sc_guard_mask_model_status"></small>',
        });
        syncGuardMaskModelStatus('gpt-<b>4o</b>');
        const status = $('#sc_guard_mask_model_status');
        expect(status.text()).toContain('gpt-<b>4o</b>');
        expect(status.children()).toHaveLength(0);
    });
});

describe('Guard Mask model status in the render pass', () => {
    const STATUS_ID = '#sc_guard_mask_model_status';

    async function renderUpdateUi(context) {
        installSummaryContext({ chat: [], ...context });
        const { $ } = installDom({ html: `<small id="sc_guard_mask_model_status"></small>` });
        const { updateUI } = await vi.importActual('../src/entry/ui.js');
        await updateUI();
        return $;
    }

    it('renders queued text and images without subtracting images twice', async () => {
        const { $ } = installDom({
            html: '<span id="sc_trigger_budget_total"></span>',
        });
        const { renderBudgetStatus } = await vi.importActual('../src/entry/ui.js');
        await renderBudgetStatus(
            { ...defaultSettings, queuedTokenBudget: 32000 },
            { queuedTokens: 5000, queuedImageTokens: 3000, queuedEstimated: false },
            { parts: [] },
        );
        expect($('#sc_trigger_budget_total').text()).toBe('5k / 32k');
    });

    it('renders the live model name from an empty chat', async () => {
        const $ = await renderUpdateUi({
            getChatCompletionModel: () => 'Claude-Sonnet-4',
        });

        expect($(STATUS_ID).text()).toContain('Claude-Sonnet-4');
    });

    it('renders a nonempty text-API connection status as unsupported', async () => {
        const $ = await renderUpdateUi({
            mainApi: 'textgenerationwebui',
            onlineStatus: 'no_connection',
        });

        expect($(STATUS_ID).text()).toContain('no_connection');
    });
});

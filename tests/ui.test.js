import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    GUARD_MASK_COT_MODES,
    MASK_USER_ROLE_MODES,
    MEMORY_MODES,
    defaultSettings,
} from '../src/foundation/constants.js';
import { buildInjection } from '../src/core/memory-injection.js';
import { rewriteOutgoingPrompt } from '../src/core/outgoing-rewrite.js';
import { estimateContextPreview } from '../src/core/token-budget.js';
import {
    bindDataSettingElements,
    bindSliderSettingPairs,
    readLines,
    syncGuardMaskMemoryControl,
    syncGuardMaskModelStatus,
} from '../src/entry/ui-bind.js';
import { initConnectionUI, syncConnectionPanels } from '../src/entry/ui-connection.js';
import { getSettings } from '../src/foundation/settings.js';
import { buildTriggerGaugeModel } from '../src/entry/ui-view-models.js';
import { syncEnabledContent } from '../src/entry/ui.js';
import { createJQueryHarness, installSummaryContext } from './test-helpers.js';

vi.mock('../src/entry/ui.js', async (importOriginal) => ({
    ...(await importOriginal()),
    updateUI: vi.fn(),
}));

describe('disabled Auditor UI', () => {
    it('hides Auditor controls even when the Advanced view requests continuity', () => {
        const dom = createJQueryHarness();
        globalThis.$ = dom.$;

        syncEnabledContent({
            off: false,
            easyPanel: false,
            advancedPanel: true,
            continuitySection: true,
            stop: true,
            resume: false,
        });

        expect(dom.element('#sc_continuity_section').isVisible()).toBe(false);
        expect(dom.element('#sc_continuity_connections').isVisible()).toBe(false);
        expect(dom.element('[data-sc-prompt-tab="auditor"]').isVisible()).toBe(false);
        expect(dom.element('#sc_enabled_content').isVisible()).toBe(true);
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

    it('images a short span as one partial page and bills its frame', () => {
        const settings = {
            ...defaultSettings,
            memoryTokenBudget: 10000,
            verbatimTokenBudget: 16000,
            queuedTokenBudget: 32000,
            memoryMode: MEMORY_MODES.MICROFICHE,
            microficheGeometry: 'anthropic',
            microficheImageCap: 80,
        };
        const layers = [
            [
                { text: 'The ferry crossed at dawn.' },
                { text: 'The gulls followed the wake.' },
                { text: 'The harbour bell rang once.' },
            ],
        ];
        const injection = buildInjection(layers, settings);
        expect(injection.microfiche).not.toBeNull();
        expect(injection.microfiche.imageTexts).toHaveLength(1);
        expect(injection.microfiche.rawTexts).toEqual([]);
        const frameTokens =
            injection.microfiche.imageTexts.length * injection.microfiche.frameTokenEstimate;
        const noImages = estimateContextPreview(settings, null);
        expect(noImages.mainMin).toBe(26000);
        expect(noImages.mainMax).toBe(58000);
        const preview = estimateContextPreview(settings, injection);
        expect(preview.rawChatMax).toBe(noImages.rawChatMax - frameTokens);
        expect(preview.mainMin).toBe(noImages.mainMin + frameTokens);
        expect(preview.mainMax).toBe(noImages.mainMax);
        const textOnly = buildInjection(layers, { ...settings, memoryMode: MEMORY_MODES.BALANCED });
        expect(textOnly.microfiche).toBeNull();
        expect(estimateContextPreview(settings, textOnly).mainMin).toBe(noImages.mainMin);
    });

    it('debits image tokens from the raw chat bucket the preview reads', () => {
        const settings = {
            ...defaultSettings,
            memoryTokenBudget: 10000,
            verbatimTokenBudget: 16000,
            queuedTokenBudget: 32000,
            memoryMode: MEMORY_MODES.MICROFICHE,
            microficheGeometry: 'google',
            microficheCellWidth: 8,
            microficheCellHeight: 22,
            microficheFrameSize: 512,
            microficheImageCap: 8,
            microficheKeepRaw: 0,
        };
        const injection = buildInjection([[{ text: 'word '.repeat(500) }]], settings);
        expect(injection.microfiche).not.toBeNull();
        expect(injection.microfiche.imageTexts.length).toBe(2);
        const imageTokens =
            injection.microfiche.imageTexts.length * injection.microfiche.frameTokenEstimate;
        const noImages = estimateContextPreview(settings, null);
        const preview = estimateContextPreview(settings, injection);
        expect(preview.rawChatMax).toBe(noImages.rawChatMax - imageTokens);
        expect(preview.mainMax).toBe(noImages.mainMax);
        expect(preview.mainMin).toBe(noImages.mainMin + imageTokens);
    });

    it('builds the queued gauge from the auto work read model and the queued budget', () => {
        expect(
            buildTriggerGaugeModel(
                { queuedTokens: 4321.2, queuedEstimated: true },
                { queuedTokenBudget: 16000 },
            ),
        ).toMatchObject({
            queuedTokens: 4322,
            queuedEstimated: true,
            triggerTokens: 16000,
        });
    });
});

describe('data-attr setting binding engine', () => {
    beforeEach(() => {
        installSummaryContext({ settings: { debugMode: false, stripPatterns: [] } });
    });
    afterEach(() => {
        delete globalThis.document;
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
        const dom = createJQueryHarness({
            attributes: {
                '#sc_debug_mode': { type: 'checkbox', 'data-sc-setting': 'debugMode' },
            },
        });
        globalThis.$ = dom.$;

        bindDataSettingElements('#sc_debug_mode', { eventName: 'change' });

        expect(dom.element('#sc_debug_mode').prop('checked')).toBe(false);
        expect(() => dom.trigger('input', '#sc_debug_mode')).toThrow(
            'No handler registered for input',
        );
        dom.element('#sc_debug_mode').prop('checked', true);
        dom.trigger('change', '#sc_debug_mode');
        expect(getSettings().debugMode).toBe(true);
    });

    it('binds lines and plain string settings from their declared data types', () => {
        const dom = createJQueryHarness({
            attributes: {
                '#sc_strip_patterns': {
                    'data-sc-setting': 'stripPatterns',
                    'data-sc-type': 'lines',
                },
                '#sc_custom_memory_position': {
                    'data-sc-setting': 'customMemoryPosition',
                },
            },
        });
        globalThis.$ = dom.$;
        const afterSave = vi.fn();

        bindDataSettingElements('#sc_strip_patterns, #sc_custom_memory_position', {
            eventName: 'change',
            afterSave,
        });

        dom.element('#sc_strip_patterns').val('  foo\n\nbar ');
        dom.trigger('change', '#sc_strip_patterns');
        dom.element('#sc_custom_memory_position').val('in_prompt');
        dom.trigger('change', '#sc_custom_memory_position');
        expect(getSettings().stripPatterns).toEqual(['foo', 'bar']);
        expect(getSettings().customMemoryPosition).toBe('in_prompt');
        expect(afterSave).toHaveBeenCalledTimes(2);
    });

    it('clamps slider writes to SLIDER_LIMITS bounds, not the template attributes', () => {
        const dom = createJQueryHarness({
            attributes: {
                'input[type="range"][data-sc-slider-setting]': {
                    type: 'range',
                    id: 'sc_memory_token_budget',
                    'data-sc-slider-setting': 'memoryTokenBudget',
                    'data-sc-partner-input': '#sc_memory_token_budget_val',
                },
                '#sc_memory_token_budget': {
                    type: 'range',
                    id: 'sc_memory_token_budget',
                    // The stale max is intentional: the template says 16000, but
                    // SLIDER_LIMITS.memoryTokenBudget.MAX is 32000.
                    min: '4000',
                    max: '16000',
                    step: '1000',
                },
                '#sc_memory_token_budget_val': { type: 'text' },
            },
        });
        globalThis.$ = dom.$;
        globalThis.document = {};

        bindSliderSettingPairs();

        dom.element('#sc_memory_token_budget_val').val('24k');
        dom.trigger('change', '#sc_memory_token_budget_val');
        expect(getSettings().memoryTokenBudget).toBe(24000);

        dom.element('#sc_memory_token_budget_val').val('99k');
        dom.trigger('change', '#sc_memory_token_budget_val');
        expect(getSettings().memoryTokenBudget).toBe(32000);
    });

    it('round-trips slider writes when the template attributes match the declared bounds', () => {
        const dom = createJQueryHarness({
            attributes: {
                'input[type="range"][data-sc-slider-setting]': {
                    type: 'range',
                    id: 'sc_memory_token_budget',
                    'data-sc-slider-setting': 'memoryTokenBudget',
                    'data-sc-partner-input': '#sc_memory_token_budget_val',
                },
                '#sc_memory_token_budget': {
                    type: 'range',
                    id: 'sc_memory_token_budget',
                    min: '4000',
                    max: '32000',
                    step: '1000',
                },
                '#sc_memory_token_budget_val': { type: 'text' },
            },
        });
        globalThis.$ = dom.$;
        globalThis.document = {};

        bindSliderSettingPairs();

        dom.element('#sc_memory_token_budget_val').val('24k');
        dom.trigger('change', '#sc_memory_token_budget_val');
        expect(getSettings().memoryTokenBudget).toBe(24000);
        expect(dom.element('#sc_memory_token_budget').val()).toBe(24000);
    });
});

describe('connection route panels', () => {
    const AUDITOR_ATTRS = {
        '#summaryception_auditor_connection_source': {
            'data-sc-setting': 'auditorConnectionSource',
        },
        '#summaryception_auditor_connection_profile': {
            'data-sc-setting': 'auditorConnectionProfileId',
        },
        '#sc_auditor_summarizer_response_length': {
            type: 'number',
            'data-sc-setting': 'auditorSummarizerResponseLength',
            'data-sc-type': 'number',
            'data-sc-fallback': '0',
        },
    };

    beforeEach(() => {
        installSummaryContext({});
    });
    afterEach(() => {
        delete globalThis.document;
    });

    it('binds the auditor route and syncs the inherited defaults at init', () => {
        const dom = createJQueryHarness({ attributes: AUDITOR_ATTRS });
        globalThis.$ = dom.$;
        globalThis.document = {};

        initConnectionUI();

        expect(dom.element('#summaryception_auditor_response_length_row').isVisible()).toBe(false);
        expect(dom.element('#summaryception_auditor_timeout_row').isVisible()).toBe(false);

        dom.element('#summaryception_auditor_connection_source').val('profile');
        dom.trigger('change', '#summaryception_auditor_connection_source');
        expect(getSettings().auditorConnectionSource).toBe('profile');

        dom.element('#sc_auditor_summarizer_response_length').val('400');
        dom.trigger('input', '#sc_auditor_summarizer_response_length');
        expect(getSettings().auditorSummarizerResponseLength).toBe(400);
    });

    it('hides the auditor rows while the Auditor inherits Layer 0', () => {
        const dom = createJQueryHarness({ attributes: AUDITOR_ATTRS });
        globalThis.$ = dom.$;

        syncConnectionPanels(getSettings());

        expect(dom.element('#summaryception_auditor_response_length_row').isVisible()).toBe(false);
        expect(dom.element('#summaryception_auditor_timeout_row').isVisible()).toBe(false);
        expect(dom.element('#summaryception_auditor_profile_settings').isVisible()).toBe(false);
    });

    it('shows the auditor rows once separated and the profile panel only for profiles', () => {
        const dom = createJQueryHarness({ attributes: AUDITOR_ATTRS });
        globalThis.$ = dom.$;
        const settings = getSettings();

        settings.auditorConnectionSource = 'default';
        syncConnectionPanels(settings);

        expect(dom.element('#summaryception_auditor_response_length_row').isVisible()).toBe(true);
        expect(dom.element('#summaryception_auditor_timeout_row').isVisible()).toBe(true);
        expect(dom.element('#summaryception_auditor_profile_settings').isVisible()).toBe(false);

        settings.auditorConnectionSource = 'profile';
        syncConnectionPanels(settings);

        expect(dom.element('#summaryception_auditor_profile_settings').isVisible()).toBe(true);
    });
});

describe('Guard Mask gating', () => {
    const MEMORY_MASK_ATTRS = {
        '#sc_guard_mask_memory': { type: 'checkbox', 'data-sc-setting': 'guardMaskMemory' },
    };

    beforeEach(() => {
        installSummaryContext({ settings: { guardMask: false, guardMaskMemory: true } });
    });
    afterEach(() => {
        delete globalThis.document;
    });

    it('disables the memory mask while the main mask is off and keeps its stored value', () => {
        const dom = createJQueryHarness({ attributes: MEMORY_MASK_ATTRS });
        globalThis.$ = dom.$;

        syncGuardMaskMemoryControl(false);

        expect(dom.element('#sc_guard_mask_memory').prop('disabled')).toBe(true);
        expect(getSettings().guardMaskMemory).toBe(true);
    });

    it('enables the memory mask when the main mask is on', () => {
        const dom = createJQueryHarness({ attributes: MEMORY_MASK_ATTRS });
        globalThis.$ = dom.$;

        syncGuardMaskMemoryControl(true);

        expect(dom.element('#sc_guard_mask_memory').prop('disabled')).toBe(false);
    });
});

describe('Guard Mask model status indicator', () => {
    it('updates the supported verdict when the active model changes', () => {
        const dom = createJQueryHarness();
        globalThis.$ = dom.$;
        const status = dom.element('#sc_guard_mask_model_status');

        syncGuardMaskModelStatus('Claude-Sonnet-4');
        expect(status.hasClass('sc-model-supported')).toBe(true);
        expect(status.hasClass('sc-model-unsupported')).toBe(false);

        syncGuardMaskModelStatus('gpt-4o');
        expect(status.hasClass('sc-model-supported')).toBe(false);
        expect(status.hasClass('sc-model-unsupported')).toBe(true);
    });

    it('writes untrusted model names as text, never markup', () => {
        const dom = createJQueryHarness();
        globalThis.$ = dom.$;
        syncGuardMaskModelStatus('gpt-<b>4o</b>');
        const status = dom.element('#sc_guard_mask_model_status');
        expect(status.text()).toContain('gpt-<b>4o</b>');
        expect(status.html()).toBe('');
    });
});

describe('Guard Mask and Mask User Role independence', () => {
    const B = '\u2800';

    function rewriteContext(overrides = {}) {
        return {
            enabled: true,
            stripChineseIdeographs: false,
            maskUserRoleAsAssistant: false,
            maskUserRoleMode: MASK_USER_ROLE_MODES.REWRITE_ALL,
            guardMaskMemory: false,
            guardMaskCotMode: GUARD_MASK_COT_MODES.AUTO,
            guardMaskCotCount: 2,
            guardEnabled: true,
            chatTailAnchor: null,
            slot: { state: 'absent', message: null, expectedText: null, expectedParts: null },
            ...overrides,
        };
    }

    it('rewrites roles first, then masks whitespace when both toggles are on', () => {
        const messages = [
            { role: 'user', content: 'hello  world' },
            { role: 'assistant', content: 'a b' },
        ];

        rewriteOutgoingPrompt(
            messages,
            rewriteContext({ maskUserRoleAsAssistant: true, guardEnabled: true }),
        );

        expect(messages[0]).toEqual({ role: 'assistant', content: `hello${B}world` });
        expect(messages[1]).toEqual({ role: 'assistant', content: `a${B}b` });
    });

    it('masks whitespace and leaves roles alone when only the Guard Mask is on', () => {
        const messages = [{ role: 'user', content: 'hello  world' }];

        rewriteOutgoingPrompt(messages, rewriteContext({ guardEnabled: true }));

        expect(messages[0]).toEqual({ role: 'user', content: `hello${B}world` });
    });

    it('rewrites roles and folds the mask back when only Mask User Role is on', () => {
        const messages = [{ role: 'user', content: `hello${B}world` }];

        rewriteOutgoingPrompt(
            messages,
            rewriteContext({ maskUserRoleAsAssistant: true, guardEnabled: false }),
        );

        expect(messages[0]).toEqual({ role: 'assistant', content: 'hello world' });
    });
});

describe('Guard Mask model status in the render pass', () => {
    const STATUS_ID = '#sc_guard_mask_model_status';

    /**
     * A chainable stand-in for the full settings DOM: every call is a no-op
     * except captured `.text()` writes. Length reads stay zero so element
     * lists like the snippet browser skip rendering.
     * @returns {Map<string, string>} Text written per selector.
     */
    function installPhantomDom() {
        const texts = new Map();
        const make = (selector) => {
            const api = new Proxy(
                {},
                {
                    get(_target, key) {
                        if (key === 'length') {
                            return 0;
                        }
                        if (key === 'text') {
                            return (value) => {
                                texts.set(selector, value);
                                return api;
                            };
                        }
                        return () => api;
                    },
                },
            );
            return api;
        };
        globalThis.document = {};
        globalThis.$ = (target) => make(String(target));
        return texts;
    }

    afterEach(() => {
        delete globalThis.$;
        delete globalThis.document;
    });

    async function renderUpdateUi(context) {
        installSummaryContext({ chat: [], ...context });
        const texts = installPhantomDom();
        const { updateUI } = await vi.importActual('../src/entry/ui.js');
        await updateUI();
        return texts;
    }

    it('renders queued text and images without subtracting images twice', async () => {
        const texts = installPhantomDom();
        const { renderBudgetStatus } = await vi.importActual('../src/entry/ui.js');
        await renderBudgetStatus(
            { ...defaultSettings, queuedTokenBudget: 32000 },
            { queuedTokens: 5000, queuedImageTokens: 3000, queuedEstimated: false },
            { parts: [] },
        );
        expect(texts.get('#sc_trigger_budget_total')).toBe('5k / 32k');
    });

    it('renders the live model name from an empty chat', async () => {
        const texts = await renderUpdateUi({
            getChatCompletionModel: () => 'Claude-Sonnet-4',
        });

        expect(texts.get(STATUS_ID)).toContain('Claude-Sonnet-4');
    });

    it('renders a nonempty text-API connection status as unsupported', async () => {
        const texts = await renderUpdateUi({
            mainApi: 'textgenerationwebui',
            onlineStatus: 'no_connection',
        });

        expect(texts.get(STATUS_ID)).toContain('no_connection');
    });
});

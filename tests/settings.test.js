import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import {
    MEMORY_MODE_PRESETS,
    MEMORY_MODES,
    UI_MODES,
    applyMemoryModePreset,
    defaultSettings,
    MEMORY_POSITIONS,
    SLIDER_LIMITS,
} from '../src/foundation/constants.js';
import {
    getEffectiveSettings,
    getSettings,
    resetSettingsToDefaults,
} from '../src/foundation/settings.js';
import { CONNECTION_ROUTES } from '../src/foundation/connection-routes.js';
import { installJQueryDom, installSummaryContext, installSillyTavernStub } from './test-helpers.js';
import {
    normalizeSettings,
    deriveAdvancedEngineTuning,
} from '../src/foundation/settings-normalizer.js';
import { initSettingsHelp } from '../src/entry/settings-help.js';
import { bindPromptProfiles } from '../src/entry/ui-events.js';

describe('settings', () => {
    /**
     * Extension settings as the host holds them: the load path's backfill, the
     * Effective Settings projection, and the defaults reset. The repair passes
     * these reach run host-free and are covered in the normalizer's own tests.
     */
    describe('getSettings', () => {
        it('returns a settings object and reuses the same reference on subsequent calls', () => {
            const first = getSettings();
            expect(typeof first).toBe('object');
            expect(getSettings()).toBe(first);
            for (const key of ['enabled', 'minSummaryTurns', 'memoryTokenBudget']) {
                expect(Object.hasOwn(first, key)).toBe(true);
            }
        });

        it('backfills missing keys in place onto a raw partial settings object', () => {
            const ctx = installSillyTavernStub({ settings: { enabled: true } });
            const settings = getSettings();
            expect(ctx.extensionSettings.summaryception).toBe(settings);
            expect(Object.hasOwn(settings, 'memoryTokenBudget')).toBe(true);
            expect(settings.enabled).toBe(true);
        });

        it('backfills the provider cache TTL from the defaults', () => {
            installSummaryContext({ settings: {} });
            expect(getSettings().cacheTtlMinutes).toBe(defaultSettings.cacheTtlMinutes);
        });
    });

    describe('memory mode transitions', () => {
        it('applies presets only on real mode transitions', () => {
            const settings = { ...defaultSettings, memoryMode: MEMORY_MODES.BALANCED };
            expect(applyMemoryModePreset(settings, MEMORY_MODES.BALANCED)).toBe(false);
            expect(applyMemoryModePreset(settings, MEMORY_MODES.PREFIX_CACHE)).toBe(true);
            expect(settings).toMatchObject(MEMORY_MODE_PRESETS[MEMORY_MODES.PREFIX_CACHE]);
            expect(applyMemoryModePreset(settings, 'invalid')).toBe(false);
        });
    });

    describe('getEffectiveSettings', () => {
        it('forces enabled:false in OFF mode (the OFF branch disables the effective settings)', () => {
            // The load-time repair overwrites enabled to match uiMode, so a raw
            // enabled:true under OFF is unobservable through getSettings(); this
            // test asserts the effective output only.
            installSummaryContext({ settings: { uiMode: UI_MODES.OFF, enabled: true } });
            const effective = getEffectiveSettings();
            expect(effective.enabled).toBe(false);
            expect(getEffectiveSettings().enabled).toBe(false);
        });

        it('returns the same settings reference in ADVANCED mode', () => {
            installSummaryContext({ settings: { uiMode: UI_MODES.ADVANCED } });
            expect(getEffectiveSettings()).toBe(getSettings());
        });
    });

    describe('resetSettingsToDefaults', () => {
        function settingsFor(overrides = {}) {
            installSummaryContext({ settings: overrides });
            return getSettings();
        }

        it('preserves every Connection Route key, the Layer 0 response length included', () => {
            const s = settingsFor();
            const edited = {};
            for (const route of Object.values(CONNECTION_ROUTES)) {
                edited[route.sourceKey] = route.sourceOptions.find(
                    (option) => option !== route.defaultSource,
                );
                edited[route.profileKey] = `profile-${route.id}`;
                edited[route.responseLengthKey] = 777;
                edited[route.timeoutKey] = 120;
            }
            Object.assign(s, edited);

            resetSettingsToDefaults();

            for (const [key, value] of Object.entries(edited)) {
                expect(s[key], key).toBe(value);
            }
        });

        it('resets plain keys to defaults and re-enables debug mode', () => {
            const s = settingsFor();
            s.injectionTemplate = 'edited';
            s.autoPaused = true;
            s.minSummaryTurns = 9;
            s.debugMode = false;

            resetSettingsToDefaults();

            expect(s.injectionTemplate).toBe(defaultSettings.injectionTemplate);
            expect(s.autoPaused).toBe(defaultSettings.autoPaused);
            expect(s.minSummaryTurns).toBe(defaultSettings.minSummaryTurns);
            expect(s.debugMode).toBe(true);
        });

        it('restores retention budgets from the preserved memory mode preset', () => {
            const s = settingsFor({ memoryMode: MEMORY_MODES.PREFIX_CACHE });
            s.verbatimTokenBudget = 1;
            s.queuedTokenBudget = 999999;

            resetSettingsToDefaults();
            expect(s).toMatchObject(MEMORY_MODE_PRESETS[MEMORY_MODES.PREFIX_CACHE]);
        });

        it('resets non-custom prompt profiles and keeps custom profiles untouched', () => {
            const s = settingsFor();
            s.promptPreset = 'narrative';
            s.summarizerUserPrompt = 'edited user prompt';
            s.promotionSystemPromptPreset = 'custom';
            s.promotionSystemPrompt = 'kept custom text';

            resetSettingsToDefaults();

            expect(s.promptPreset).toBe(defaultSettings.promptPreset);
            expect(s.summarizerUserPrompt).toBe(defaultSettings.summarizerUserPrompt);
            expect(s.promotionSystemPromptPreset).toBe('custom');
            expect(s.promotionSystemPrompt).toBe('kept custom text');
        });

        it('resets both recall profiles and keeps custom recall text untouched', () => {
            const s = settingsFor();
            s.layer0RecallPreset = 'narrative';
            s.layer0RecallBody = 'edited recall body';
            s.promotionRecallPreset = 'custom';
            s.promotionRecallBody = 'kept custom recall';

            resetSettingsToDefaults();

            expect(s.layer0RecallPreset).toBe(defaultSettings.layer0RecallPreset);
            expect(s.layer0RecallBody).toBe(defaultSettings.layer0RecallBody);
            expect(s.promotionRecallPreset).toBe('custom');
            expect(s.promotionRecallBody).toBe('kept custom recall');
        });

        it('copies default arrays instead of aliasing them', () => {
            const s = settingsFor();
            s.stripPatterns.push('extra-pattern');

            resetSettingsToDefaults();

            expect(s.stripPatterns).toEqual(defaultSettings.stripPatterns);
            expect(s.stripPatterns).not.toBe(defaultSettings.stripPatterns);
        });

        it('keeps the Off Operation Mode and its gate through a reset', () => {
            const s = settingsFor({
                uiMode: UI_MODES.OFF,
                configMode: UI_MODES.ADVANCED,
                enabled: false,
            });

            resetSettingsToDefaults();

            expect(s).toMatchObject({
                uiMode: UI_MODES.OFF,
                configMode: UI_MODES.ADVANCED,
                enabled: false,
            });
        });
    });
});

describe('settings-normalizer', () => {
    /**
     * The read-time Settings Normalization pass. It never touches the host, so a
     * stored settings object is the entire fixture: no installed SillyTavern
     * context, no chat metadata.
     */
    function normalize(overrides = {}) {
        const settings = { ...defaultSettings, ...overrides };
        return { settings, changed: normalizeSettings(settings) };
    }

    describe('normalizeSettings', () => {
        it('keeps the default summary target when Model context retunes the engine', () => {
            const settings = { ...defaultSettings };
            deriveAdvancedEngineTuning(settings);
            expect(settings.layer0SummaryTokenTarget).toBe(280);
        });

        it('reports no change for a legal stored object', () => {
            expect(normalize().changed).toBe(false);
        });

        it('clamps without reporting a change, so the load path persists on repair only', () => {
            const { settings, changed } = normalize({ verbatimTokenBudget: 999 });
            expect(changed).toBe(false);
            expect(settings.verbatimTokenBudget).toBe(SLIDER_LIMITS.verbatimTokenBudget.MIN);
        });

        it('resets unsupported memory modes to the current default', () => {
            expect(normalize({ memoryMode: 'append_only' }).settings.memoryMode).toBe(
                MEMORY_MODES.BALANCED,
            );
            expect(normalize({ memoryMode: 'not-a-mode' }).settings.memoryMode).toBe(
                MEMORY_MODES.BALANCED,
            );
        });

        it('keeps a supported prompt placement at depth zero', () => {
            const { settings, changed } = normalize({
                customMemoryPosition: MEMORY_POSITIONS.IN_PROMPT,
                customMemoryDepth: 0,
            });

            expect(changed).toBe(false);
            expect(settings.customMemoryPosition).toBe(MEMORY_POSITIONS.IN_PROMPT);
            expect(settings.customMemoryDepth).toBe(0);
        });

        it('keeps an explicit non-default placement or depth', () => {
            const promptDepth = normalize({
                customMemoryPosition: MEMORY_POSITIONS.IN_PROMPT,
                customMemoryDepth: 5,
            });
            expect(promptDepth.changed).toBe(false);
            expect(promptDepth.settings.customMemoryPosition).toBe(MEMORY_POSITIONS.IN_PROMPT);
            expect(promptDepth.settings.customMemoryDepth).toBe(5);

            const chatDepth = normalize({
                customMemoryPosition: MEMORY_POSITIONS.IN_CHAT,
                customMemoryDepth: SLIDER_LIMITS.customMemoryDepth.MAX,
            });
            expect(chatDepth.changed).toBe(false);
            expect(chatDepth.settings.customMemoryPosition).toBe(MEMORY_POSITIONS.IN_CHAT);
            expect(chatDepth.settings.customMemoryDepth).toBe(SLIDER_LIMITS.customMemoryDepth.MAX);
        });

        it('defaults an invalid placement to the chat-start default', () => {
            const { settings } = normalize({ customMemoryPosition: 'bogus' });
            expect(settings.customMemoryPosition).toBe(MEMORY_POSITIONS.IN_CHAT);
        });

        it('defaults and clamps independent recent and queued budgets', () => {
            const { settings } = normalize({ verbatimTokenBudget: 999, queuedTokenBudget: 999999 });
            expect(settings).toMatchObject({
                verbatimTokenBudget: SLIDER_LIMITS.verbatimTokenBudget.MIN,
                queuedTokenBudget: SLIDER_LIMITS.queuedTokenBudget.MAX,
            });
        });

        it('clamps route timeouts above the slider max', () => {
            const { settings } = normalize({
                requestTimeoutSeconds: 8000,
                mergeRequestTimeoutSeconds: 8000,
                fallbackRequestTimeoutSeconds: 8000,
            });
            expect(settings).toMatchObject({
                requestTimeoutSeconds: SLIDER_LIMITS.requestTimeoutSeconds.MAX,
                mergeRequestTimeoutSeconds: SLIDER_LIMITS.mergeRequestTimeoutSeconds.MAX,
                fallbackRequestTimeoutSeconds: SLIDER_LIMITS.fallbackRequestTimeoutSeconds.MAX,
            });
        });

        it('defaults and clamps the provider cache TTL', () => {
            expect(normalize({ cacheTtlMinutes: 9999 }).settings.cacheTtlMinutes).toBe(
                SLIDER_LIMITS.cacheTtlMinutes.MAX,
            );
        });

        it('repairs any route source that no option accepts', () => {
            const overrides = {};
            for (const route of Object.values(CONNECTION_ROUTES)) {
                overrides[route.sourceKey] = 'bogus';
            }
            const { settings } = normalize(overrides);

            for (const route of Object.values(CONNECTION_ROUTES)) {
                expect(settings[route.sourceKey], route.sourceKey).toBe(
                    defaultSettings[route.sourceKey],
                );
            }
        });

        it('enforces the retention invariants after clamping', () => {
            const turns = normalize({ minSummaryTurns: 8, maxSummaryTurns: 2 }).settings;
            expect(turns.maxSummaryTurns).toBe(turns.minSummaryTurns);

            const budget = normalize({
                maxL0SourceTokens: SLIDER_LIMITS.maxL0SourceTokens.MIN,
                minSummaryBudget: SLIDER_LIMITS.minSummaryBudget.MAX,
            }).settings;
            expect(budget.minSummaryBudget).toBeLessThanOrEqual(budget.maxL0SourceTokens);
        });
    });

    describe('normalizeSettings recall profiles', () => {
        it('defaults both recall pairs when the stored preset is invalid', () => {
            const { settings, changed } = normalize({
                layer0RecallPreset: 'bogus',
                layer0RecallBody: 'drifted layer0 text',
                promotionRecallPreset: 'also-bogus',
                promotionRecallBody: 'drifted promotion text',
            });

            expect(changed).toBe(true);
            expect(settings.layer0RecallPreset).toBe(defaultSettings.layer0RecallPreset);
            expect(settings.layer0RecallBody).toBe(defaultSettings.layer0RecallBody);
            expect(settings.promotionRecallPreset).toBe(defaultSettings.promotionRecallPreset);
            expect(settings.promotionRecallBody).toBe(defaultSettings.promotionRecallBody);
        });

        it('forces the preset text over drifted text for a valid non-custom preset', () => {
            const { settings } = normalize({
                layer0RecallPreset: 'narrative',
                layer0RecallBody: 'stale shipped copy',
                promotionRecallPreset: 'narrative',
                promotionRecallBody: 'stale shipped copy',
            });

            expect(settings.layer0RecallBody).toBe(defaultSettings.layer0RecallBody);
            expect(settings.promotionRecallBody).toBe(defaultSettings.promotionRecallBody);
        });

        it('keeps non-blank custom recall text and defaults a blank custom body', () => {
            const kept = normalize({
                layer0RecallPreset: 'custom',
                layer0RecallBody: 'my recall checklist',
                promotionRecallPreset: 'custom',
                promotionRecallBody: 'my promotion checklist',
            }).settings;
            expect(kept.layer0RecallBody).toBe('my recall checklist');
            expect(kept.promotionRecallBody).toBe('my promotion checklist');

            const blank = normalize({
                layer0RecallPreset: 'custom',
                layer0RecallBody: '   ',
                promotionRecallPreset: 'custom',
                promotionRecallBody: '',
            }).settings;
            expect(blank.layer0RecallPreset).toBe(defaultSettings.layer0RecallPreset);
            expect(blank.layer0RecallBody).toBe(defaultSettings.layer0RecallBody);
            expect(blank.promotionRecallPreset).toBe(defaultSettings.promotionRecallPreset);
            expect(blank.promotionRecallBody).toBe(defaultSettings.promotionRecallBody);
        });
    });
});

describe('settings-help', () => {
    let dom;

    function installHelpDom() {
        dom = installJQueryDom({
            html: `
                <div class="sc-settings">
                    <label class="checkbox_label sc-toggle-row" for="sc_guard_mask">
                        <span class="sc-toggle-copy">
                            <span class="sc-toggle-title">Braille Guard Mask</span>
                            <small class="sc-hint">Masks whitespace runs on supported models.</small>
                            <small class="sc-hint sc-guard-model-status"
                                id="sc_guard_mask_model_status" aria-live="polite">Supported model: Claude-Sonnet-4</small>
                        </span>
                        <input type="checkbox" id="sc_guard_mask" />
                    </label>
                </div>
            `,
        });
        const { $ } = dom;
        return {
            control: $('#sc_guard_mask'),
            hint: $('.sc-hint').first(),
            row: $('.sc-toggle-row'),
            status: $('#sc_guard_mask_model_status'),
        };
    }

    describe('settings help', () => {
        afterEach(() => {
            dom?.cleanup();
            dom = undefined;
        });

        it('keeps the rendered hints and live model status intact', () => {
            const { hint, row, status } = installHelpDom();

            initSettingsHelp();

            expect(globalThis.document.body.contains(hint[0])).toBe(true);
            expect(hint.text()).toBe('Masks whitespace runs on supported models.');
            expect(globalThis.document.body.contains(status[0])).toBe(true);
            expect(status.attr('aria-live')).toBe('polite');
            expect(status.text()).toBe('Supported model: Claude-Sonnet-4');
            expect(row.find('.sc-hint').length).toBe(2);
        });

        it('describes each control with its static HTML hint', () => {
            const { control, hint, status } = installHelpDom();

            initSettingsHelp();

            const hintId = hint.attr('id');
            expect(hintId).toBeTruthy();
            expect(control.attr('aria-describedby')).toBe(hintId);
            expect(control.attr('aria-describedby')).not.toContain(status.attr('id'));
        });
    });
});

describe('ui-prompts', () => {
    describe('prompt profile bindings', () => {
        const PROFILE_HTML = `
            <select id="sc_prompt_preset">
                <option value="narrative">Narrative</option>
                <option value="custom">Custom</option>
            </select>
            <textarea id="sc_summarizer_user_prompt"></textarea>
            <select id="sc_layer0_recall_preset">
                <option value="narrative">Narrative</option>
                <option value="custom">Custom</option>
            </select>
            <textarea id="sc_layer0_recall_body"></textarea>
            <select id="sc_promotion_recall_preset">
                <option value="narrative">Narrative</option>
                <option value="custom">Custom</option>
            </select>
            <textarea id="sc_promotion_recall_body"></textarea>
        `;
        let dom;
        let saveSettingsDebounced;

        beforeEach(() => {
            saveSettingsDebounced = vi.fn();
            installSummaryContext({ settings: { debugMode: false }, saveSettingsDebounced });
            dom = installJQueryDom({ html: PROFILE_HTML });
            getSettings();
            saveSettingsDebounced.mockClear();
        });

        afterEach(() => {
            dom?.cleanup();
            dom = undefined;
        });

        it('fills the textarea and persists both settings keys when a valid preset is selected', () => {
            bindPromptProfiles();

            dom.$('#sc_prompt_preset').val('narrative').trigger('change');

            const s = getSettings();
            expect(s.promptPreset).toBe('narrative');
            expect(s.summarizerUserPrompt).toBe(defaultSettings.summarizerUserPrompt);
            expect(dom.$('#sc_summarizer_user_prompt').val()).toBe(
                defaultSettings.summarizerUserPrompt,
            );
            expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
        });

        it('snaps an unknown preset value back to the field default without writing settings', () => {
            bindPromptProfiles();

            const select = dom.$('#sc_prompt_preset');
            select.val('bogus-preset').trigger('change');

            expect(select.val()).toBe('narrative');
            expect(saveSettingsDebounced).not.toHaveBeenCalled();
            const s = getSettings();
            expect(s.promptPreset).toBe('narrative');
            expect(s.summarizerUserPrompt).toBe(defaultSettings.summarizerUserPrompt);
        });

        it('flips the profile to custom and updates the select when the textarea is edited', () => {
            bindPromptProfiles();

            dom.$('#sc_summarizer_user_prompt').val('my custom prompt').trigger('input');

            const s = getSettings();
            expect(s.summarizerUserPrompt).toBe('my custom prompt');
            expect(s.promptPreset).toBe('custom');
            expect(dom.$('#sc_prompt_preset').val()).toBe('custom');
            expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
        });

        it('fills the layer0 recall textarea and persists both recall keys from the preset', () => {
            bindPromptProfiles();

            dom.$('#sc_layer0_recall_preset').val('narrative').trigger('change');

            const s = getSettings();
            expect(s.layer0RecallPreset).toBe('narrative');
            expect(s.layer0RecallBody).toBe(defaultSettings.layer0RecallBody);
            expect(dom.$('#sc_layer0_recall_body').val()).toBe(defaultSettings.layer0RecallBody);
        });

        it('flips the layer0 recall profile to custom when its textarea is edited', () => {
            bindPromptProfiles();

            dom.$('#sc_layer0_recall_body').val('my recall checklist').trigger('input');

            const s = getSettings();
            expect(s.layer0RecallBody).toBe('my recall checklist');
            expect(s.layer0RecallPreset).toBe('custom');
            expect(dom.$('#sc_layer0_recall_preset').val()).toBe('custom');
        });

        it('binds the promotion recall pair the same way', () => {
            bindPromptProfiles();

            dom.$('#sc_promotion_recall_body').val('my promotion recall').trigger('input');

            const s = getSettings();
            expect(s.promotionRecallBody).toBe('my promotion recall');
            expect(s.promotionRecallPreset).toBe('custom');
            expect(dom.$('#sc_promotion_recall_preset').val()).toBe('custom');
        });
    });
});

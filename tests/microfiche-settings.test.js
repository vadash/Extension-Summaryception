import { afterEach, describe, expect, it } from 'vitest';

import {
    MEMORY_MODES,
    MEMORY_MODE_PRESETS,
    MICROFICHE_GEOMETRY_PRESETS,
    applyMemoryModePreset,
    applyMicroficheGeometryPreset,
    applyMicroficheShapeAsCustom,
    defaultSettings,
    lookupModelShapes,
} from '../src/foundation/constants.js';
import * as constants from '../src/foundation/constants.js';
import { buildInjection } from '../src/core/memory-injection.js';
import { buildMicroficheRawSlice } from '../src/core/microfiche-policy.js';
import { describeMicroficheBilling, estimateContextPreview } from '../src/core/token-budget.js';
import { getChatStore } from '../src/foundation/chat-store.js';
import {
    getEffectiveSettings,
    getSettings,
    resetSettingsToDefaults,
} from '../src/foundation/settings.js';
import { normalizeSettings } from '../src/foundation/settings-normalizer.js';
import { syncDataSettingElements } from '../src/entry/ui-bind.js';
import {
    installJQueryDom,
    installSummaryContext,
    makeForegroundGate,
    makeMemoryInjectionWriter,
    makeMessages,
    makePreservedApproval,
    makeSummaryStore,
} from './test-helpers.js';

let dom;

afterEach(() => {
    dom?.cleanup();
    dom = undefined;
});

function normalize(overrides = {}) {
    const settings = { ...defaultSettings, ...overrides };
    return { settings, changed: normalizeSettings(settings) };
}

function settingsFor(overrides = {}) {
    installSummaryContext({ settings: overrides });
    return getSettings();
}

describe('microfiche memory mode', () => {
    it('registers microfiche as a selectable mode', () => {
        expect(MEMORY_MODES.MICROFICHE).toBe('microfiche');
        expect(constants.SELECTABLE_MEMORY_MODES ?? []).toContain(MEMORY_MODES.BALANCED);
        expect(constants.SELECTABLE_MEMORY_MODES ?? []).toContain(MEMORY_MODES.PREFIX_CACHE);
        expect(constants.SELECTABLE_MEMORY_MODES ?? []).toContain(MEMORY_MODES.MICROFICHE);
    });

    it('stamps retention on balanced-to-microfiche and restores on the way back', () => {
        const settings = { ...defaultSettings, memoryMode: MEMORY_MODES.BALANCED };
        expect(applyMemoryModePreset(settings, MEMORY_MODES.MICROFICHE)).toBe(true);
        expect(settings.memoryMode).toBe(MEMORY_MODES.MICROFICHE);
        expect(settings).toMatchObject(MEMORY_MODE_PRESETS[MEMORY_MODES.MICROFICHE]);
        expect(applyMemoryModePreset(settings, MEMORY_MODES.BALANCED)).toBe(true);
        expect(settings).toMatchObject(MEMORY_MODE_PRESETS[MEMORY_MODES.BALANCED]);
    });

    it('keeps microfiche mode through normalization', () => {
        const { settings, changed } = normalize({
            memoryMode: MEMORY_MODES.MICROFICHE,
            atomicPartitions: true,
        });
        expect(settings.memoryMode).toBe(MEMORY_MODES.MICROFICHE);
        expect(settings.atomicPartitions).toBe(true);
        expect(changed).toBe(false);
    });

    it('preserves microfiche across a defaults reset and re-applies its preset', () => {
        const s = settingsFor({ memoryMode: MEMORY_MODES.MICROFICHE });
        s.verbatimTokenBudget = 1;
        s.queuedTokenBudget = 999999;
        s.microficheKeepRaw = 99;
        resetSettingsToDefaults();
        expect(s.memoryMode).toBe(MEMORY_MODES.MICROFICHE);
        expect(s).toMatchObject(MEMORY_MODE_PRESETS[MEMORY_MODES.MICROFICHE]);
        expect(s.microficheKeepRaw).toBe(defaultSettings.microficheKeepRaw);
    });
});

describe('microfiche normalization', () => {
    it('clamps out-of-range numerics into their slider bounds', () => {
        const { settings } = normalize({
            microficheKeepRaw: 99,
            microficheImageCap: 999,
            microficheCellWidth: 99,
            microficheCellHeight: 1,
            microficheLineRepeat: 99,
            microficheFrameSize: 99999,
            microficheColumns: 99,
        });
        expect(settings).toMatchObject({
            microficheKeepRaw: 10,
            microficheImageCap: 80,
            microficheCellWidth: 16,
            microficheCellHeight: 6,
            microficheLineRepeat: 2,
            microficheFrameSize: 2608,
            microficheColumns: 2,
        });
    });

    it('falls back to the range floor for garbage numerics', () => {
        const { settings } = normalize({
            microficheKeepRaw: 'bogus',
            microficheImageCap: 'bogus',
            microficheCellWidth: 'bogus',
            microficheCellHeight: 'bogus',
            microficheLineRepeat: 'bogus',
            microficheFrameSize: 'bogus',
            microficheColumns: 'bogus',
        });
        expect(settings).toMatchObject({
            microficheKeepRaw: 0,
            microficheImageCap: 1,
            microficheCellWidth: 5,
            microficheCellHeight: 6,
            microficheLineRepeat: 1,
            microficheFrameSize: 512,
            microficheColumns: 1,
        });
    });

    it('snaps frame size to its step', () => {
        expect(normalize({ microficheFrameSize: 2050 }).settings.microficheFrameSize).toBe(2048);
        expect(normalize({ microficheFrameSize: 2054 }).settings.microficheFrameSize).toBe(2056);
    });

    it('accepts numeric strings for columns and line repeat', () => {
        const { settings } = normalize({ microficheColumns: '2', microficheLineRepeat: '2' });
        expect(settings.microficheColumns).toBe(2);
        expect(settings.microficheLineRepeat).toBe(2);
    });

    it('keeps every listed font, variant, and geometry name', () => {
        for (const font of constants.MICROFICHE_FONTS ?? []) {
            expect(normalize({ microficheFont: font }).settings.microficheFont).toBe(font);
        }
        for (const variant of constants.MICROFICHE_VARIANTS ?? []) {
            expect(normalize({ microficheVariant: variant }).settings.microficheVariant).toBe(
                variant,
            );
        }
        for (const geometry of constants.MICROFICHE_GEOMETRY_NAMES ?? []) {
            expect(normalize({ microficheGeometry: geometry }).settings.microficheGeometry).toBe(
                geometry,
            );
        }
    });

    it('falls back to defaults for unknown font, variant, and geometry', () => {
        const { settings } = normalize({
            microficheFont: 'bogus',
            microficheVariant: 'bogus',
            microficheGeometry: 'bogus',
        });
        expect(settings.microficheFont).toBe(defaultSettings.microficheFont);
        expect(settings.microficheVariant).toBe(defaultSettings.microficheVariant);
        expect(settings.microficheGeometry).toBe(defaultSettings.microficheGeometry);
    });

    it('coerces the Old Chat Photos toggle and drops retired stored keys', () => {
        const kept = normalize({ microficheFrozenRawImages: true }).settings;
        expect(kept.microficheFrozenRawImages).toBe(true);
        const repaired = normalize({
            obsoleteMicroficheToggle: false,
            microficheFrozenRawImages: 1,
        });
        expect(repaired.settings.microficheFrozenRawImages).toBe(false);
        expect(repaired.settings).not.toHaveProperty('obsoleteMicroficheToggle');
        expect(repaired.changed).toBe(true);
    });

    it('drops unknown render settings', () => {
        const stretched = normalize({ microficheStretch: true });
        expect(stretched.settings).not.toHaveProperty('microficheStretch');
        expect(stretched.changed).toBe(true);
    });

    it('keeps stopword dim a strict boolean', () => {
        const kept = normalize({ microficheStopwordDim: true }).settings;
        expect(kept.microficheStopwordDim).toBe(true);
        const dropped = normalize({ microficheStopwordDim: 1 }).settings;
        expect(dropped.microficheStopwordDim).toBe(false);
    });

    it('resets a non-string model name and leaves text untouched', () => {
        expect(normalize({ microficheModelName: 42 }).settings.microficheModelName).toBe('');
        expect(
            normalize({ microficheModelName: 'Gemini 2.0 Flash' }).settings.microficheModelName,
        ).toBe('Gemini 2.0 Flash');
    });
});

describe('microfiche geometry catalogue', () => {
    it('stamps render knobs only, never billing or budget', () => {
        const settings = {
            ...defaultSettings,
            microficheGeometry: 'custom',
            microficheFrameSize: 512,
        };
        expect(constants.applyMicroficheGeometryPreset(settings, 'google')).toBe(true);
        expect(settings.microficheGeometry).toBe('google');
        expect(settings).toMatchObject({
            microficheFont: '8x13',
            microficheCellWidth: 8,
            microficheCellHeight: 22,
            microficheVariant: 'bw',
            microficheLineRepeat: 1,
            microficheFrameSize: 1568,
        });
        expect(settings).not.toHaveProperty('frameTokenEstimate');
        expect(settings).not.toHaveProperty('imageBudget');
        expect(settings).not.toHaveProperty('microficheStretch');
        const customStart = { ...defaultSettings, microficheGeometry: 'anthropic' };
        expect(constants.applyMicroficheShapeAsCustom(customStart, 'openai')).toBe(true);
        expect(customStart.microficheGeometry).toBe('custom');
        expect(customStart).not.toHaveProperty('frameTokenEstimate');
        expect(customStart).not.toHaveProperty('imageBudget');
    });

    it('looks up shapes by case-insensitive substring', () => {
        expect(typeof constants.lookupModelShapes).toBe('function');
        expect(constants.lookupModelShapes('').map((shape) => shape.preset)).toEqual([
            'anthropic',
            'google',
            'openai',
        ]);
        expect(constants.lookupModelShapes('GEM').map((shape) => shape.preset)).toEqual(['google']);
        expect(constants.lookupModelShapes('deep').map((shape) => shape.preset)).toEqual([
            'openai',
        ]);
        expect(constants.lookupModelShapes('glm').map((shape) => shape.preset)).toEqual([
            'anthropic',
        ]);
        expect(constants.lookupModelShapes('no-such-model')).toEqual([]);
        expect(constants.lookupModelShapes('e').length).toBeLessThanOrEqual(3);
    });
});

describe('microfiche panels', () => {
    it('saves the Old Chat Photos toggle on change and restores it on the next sync', async () => {
        installSummaryContext({ settings: { microficheFrozenRawImages: false } });
        dom = installJQueryDom({
            html: '<input type="checkbox" id="sc_microfiche_frozen_raw_images" data-sc-setting="microficheFrozenRawImages" />',
        });
        const { bindUIEvents } = await import('../src/entry/ui-events.js');
        const { gate } = makeForegroundGate();
        bindUIEvents({
            notify: null,
            gate,
            queue: { request: async () => {} },
            manualRunnerDeps: { queue: { isBusy: () => false } },
            preservedApproval: makePreservedApproval({ gate }),
        });

        for (const id of ['sc_microfiche_frozen_raw_images']) {
            const $toggle = dom.$(`#${id}`);
            expect($toggle.prop('checked'), id).toBe(false);
            $toggle.prop('checked', true).trigger('change');
            expect(getSettings().microficheFrozenRawImages, id).toBe(true);
            expect(getEffectiveSettings().microficheFrozenRawImages, id).toBe(true);
            // A later render pass re-reads the saved settings into the control.
            $toggle.prop('checked', false);
            syncDataSettingElements(`#${id}`, getSettings());
            expect($toggle.prop('checked'), id).toBe(true);
        }
    });

    it('bills the re-sealed pages after the writer follows memory-less chat growth', async () => {
        const settings = {
            ...defaultSettings,
            memoryMode: MEMORY_MODES.MICROFICHE,
            microficheGeometry: 'google',
            microficheFrameSize: 512,
            microficheImageCap: 8,
            microficheKeepRaw: 0,
            microficheFrozenRawImages: true,
            verbatimTokenBudget: 20000,
            queuedTokenBudget: 16000,
        };
        const chat = makeMessages(1, { mes: 'lorem ipsum dolor sit amet '.repeat(170) });
        installSummaryContext({
            chat,
            metadata: { summaryception: makeSummaryStore({ layers: [] }) },
            settings,
        });
        const writer = makeMemoryInjectionWriter();
        writer.update();
        const { buildUiInjection } = await import('../src/entry/ui.js');
        const before = buildUiInjection(
            getChatStore(),
            getEffectiveSettings(),
            writer.getSealedPlans(),
        );
        const sealedBefore = before.microficheRaw.imageTexts.length;

        chat.push(...makeMessages(12, { mes: 'lorem ipsum dolor sit amet '.repeat(170) }));
        writer.update();
        const after = buildUiInjection(
            getChatStore(),
            getEffectiveSettings(),
            writer.getSealedPlans(),
        );

        expect(sealedBefore).toBeGreaterThan(0);
        expect(after.microficheRaw.imageTexts.length).toBeGreaterThan(sealedBefore);
    });

    it('bills the writer-sealed frozen raw pages, not a longer fresh slice', async () => {
        const settings = {
            ...defaultSettings,
            memoryMode: MEMORY_MODES.MICROFICHE,
            microficheGeometry: 'google',
            microficheFrameSize: 512,
            microficheImageCap: 8,
            microficheKeepRaw: 0,
            microficheFrozenRawImages: true,
            verbatimTokenBudget: 20000,
            queuedTokenBudget: 16000,
        };
        const chat = makeMessages(1, { mes: 'lorem ipsum dolor sit amet '.repeat(170) });
        installSummaryContext({
            chat,
            metadata: { summaryception: makeSummaryStore({ layers: [] }) },
            settings,
        });
        const writer = makeMemoryInjectionWriter();
        writer.update();
        const sealed = writer.getSealedPlans();
        expect(sealed.microficheRaw.imageTexts.length).toBeGreaterThan(0);

        // Chat growth after the seal: the writer has not updated, so billing
        // must keep the sealed pages even though a fresh slice is now longer.
        chat.push(...makeMessages(12, { mes: 'lorem ipsum dolor sit amet '.repeat(170) }));
        const { buildUiInjection } = await import('../src/entry/ui.js');
        const injection = buildUiInjection(
            getChatStore(),
            getEffectiveSettings(),
            writer.getSealedPlans(),
        );

        expect(injection.microficheRaw.imageTexts).toEqual(sealed.microficheRaw.imageTexts);
        const fresh = buildInjection(getChatStore().layers, getEffectiveSettings(), null, {
            rawTexts: buildMicroficheRawSlice(chat, getChatStore(), getEffectiveSettings()),
        });
        expect(fresh.microficheRaw.imageTexts.length).toBeGreaterThan(
            sealed.microficheRaw.imageTexts.length,
        );

        const billing = describeMicroficheBilling(injection, getEffectiveSettings());
        expect(billing.images).toBe(sealed.microficheRaw.imageTexts.length);
        const frameEstimate = MICROFICHE_GEOMETRY_PRESETS.google.frameTokenEstimate;
        const bucket =
            getEffectiveSettings().verbatimTokenBudget + getEffectiveSettings().queuedTokenBudget;
        expect(billing.imageTokens).toBe(billing.images * frameEstimate);
        expect(billing.bucketAfterImages).toBe(bucket - billing.imageTokens);
    });
    it('bills memory with no toggle and nulls raw when Old Chat Photos is off', async () => {
        const chat = makeMessages(8, { mes: 'lorem ipsum dolor sit amet '.repeat(170) });
        const layers = [
            [{ text: `Snippet ${'word '.repeat(1200)}`, sourceMessageIds: [chat[0].sc_id] }],
        ];
        installSummaryContext({
            chat,
            metadata: { summaryception: makeSummaryStore({ layers }) },
            settings: {
                ...defaultSettings,
                memoryMode: MEMORY_MODES.MICROFICHE,
                microficheGeometry: 'google',
                microficheFrameSize: 512,
                microficheImageCap: 8,
                microficheKeepRaw: 0,
                microficheFrozenRawImages: true,
                verbatimTokenBudget: 20000,
                queuedTokenBudget: 16000,
            },
        });
        const writer = makeMemoryInjectionWriter();
        writer.update();
        const sealed = writer.getSealedPlans();
        expect(sealed.microfiche.imageTexts.length).toBeGreaterThan(0);
        expect(sealed.microficheRaw.imageTexts.length).toBeGreaterThan(0);

        const { buildUiInjection } = await import('../src/entry/ui.js');
        const off = { ...getEffectiveSettings(), microficheFrozenRawImages: false };
        const billed = buildUiInjection(getChatStore(), off, writer.getSealedPlans());
        expect(billed.microfiche.imageTexts).toEqual(sealed.microfiche.imageTexts);
        expect(billed.microficheRaw).toBeNull();
    });
});

describe('microfiche geometry presets', () => {
    it('stamps the Google family preset into the explicit knobs', () => {
        const settings = { ...defaultSettings, microficheGeometry: 'custom' };
        expect(applyMicroficheGeometryPreset(settings, 'google')).toBe(true);
        expect(settings).toMatchObject({
            microficheGeometry: 'google',
            microficheFont: '8x13',
            microficheCellWidth: 8,
            microficheCellHeight: 22,
            microficheVariant: 'bw',
            microficheStopwordDim: false,
            microficheColumns: 1,
            microficheLineRepeat: 1,
            microficheFrameSize: 1568,
        });
        expect(settings).not.toHaveProperty('microficheStretch');
    });

    it('keeps values when switching to custom and when the preset repeats', () => {
        const settings = { ...defaultSettings, microficheGeometry: 'anthropic' };
        expect(applyMicroficheGeometryPreset(settings, 'custom')).toBe(true);
        expect(settings.microficheGeometry).toBe('custom');
        expect(settings.microficheFont).toBe(defaultSettings.microficheFont);
        expect(applyMicroficheGeometryPreset(settings, 'custom')).toBe(false);
        const stamped = { ...settings };
        expect(applyMicroficheGeometryPreset(stamped, 'anthropic')).toBe(true);
        expect(applyMicroficheGeometryPreset(stamped, 'anthropic')).toBe(false);
    });

    it('loads a looked-up shape as the custom starting point', () => {
        const [shape] = lookupModelShapes('deep');
        expect(shape.preset).toBe('openai');
        const settings = { ...defaultSettings, microficheGeometry: 'anthropic' };
        expect(applyMicroficheShapeAsCustom(settings, shape.preset)).toBe(true);
        expect(settings.microficheGeometry).toBe('custom');
        expect(settings.microficheFrameSize).toBe(MICROFICHE_GEOMETRY_PRESETS.openai.frameSize);
        expect(applyMicroficheShapeAsCustom(settings, 'bogus')).toBe(false);
    });

    it('toggles the microfiche rows only on the microfiche mode', async () => {
        const { syncMemoryModeControls } = await import('../src/entry/ui.js');
        const toggles = {};
        globalThis.$ = (selector) => ({
            toggle(shown) {
                toggles[selector] = shown;
            },
            is: () => false,
            prop() {},
        });

        syncMemoryModeControls({
            memoryMode: MEMORY_MODES.MICROFICHE,
            microficheGeometry: 'google',
        });
        expect(toggles['.sc-microfiche-mode-row']).toBe(true);
        expect(toggles['.sc-cache-mode-row']).toBe(false);
        expect(toggles['#sc_memory_help_microfiche']).toBe(true);
        expect(toggles['#sc_memory_help_prefix_cache']).toBe(false);

        syncMemoryModeControls({ memoryMode: MEMORY_MODES.BALANCED, microficheGeometry: 'custom' });
        expect(toggles['.sc-microfiche-mode-row']).toBe(false);
        expect(toggles['#sc_memory_help_microfiche']).toBe(false);
        delete globalThis.$;
    });

    it('shows the chat depth control for the default placement', async () => {
        const { syncMemoryModeControls } = await import('../src/entry/ui.js');
        const toggles = {};
        globalThis.$ = (selector) => ({
            toggle(shown) {
                toggles[selector] = shown;
            },
            is: () => false,
            prop() {},
        });

        syncMemoryModeControls(defaultSettings);
        expect(toggles['#sc_custom_memory_depth_row']).toBe(true);
        expect(toggles['#sc_custom_memory_role_row']).toBe(true);
        expect(toggles['#sc_macro_memory_note']).toBe(false);
        delete globalThis.$;
    });

    it('locks explicit geometry inputs unless the geometry is custom', async () => {
        const { syncMemoryModeControls } = await import('../src/entry/ui.js');
        const seen = {};
        globalThis.$ = (selector) => ({
            toggle() {},
            is: () => false,
            prop(name, value) {
                if (value === undefined) {
                    return seen[`${selector}:${name}`];
                }
                seen[`${selector}:${name}`] = value;
                return this;
            },
        });
        const locked = [
            '#sc_microfiche_font',
            '#sc_microfiche_cell_width',
            '#sc_microfiche_cell_height',
            '#sc_microfiche_variant',
            '#sc_microfiche_stopword_dim',
            '#sc_microfiche_columns',
            '#sc_microfiche_line_repeat',
            '#sc_microfiche_frame_size',
        ];
        syncMemoryModeControls({ memoryMode: MEMORY_MODES.BALANCED, microficheGeometry: 'google' });
        for (const selector of locked) {
            expect(seen[`${selector}:disabled`]).toBe(true);
        }
        expect(seen['#sc_microfiche_geometry:disabled']).toBeUndefined();
        expect(seen['#sc_microfiche_model_name:disabled']).toBeUndefined();
        syncMemoryModeControls({ memoryMode: MEMORY_MODES.BALANCED, microficheGeometry: 'custom' });
        for (const selector of locked) {
            expect(seen[`${selector}:disabled`]).toBe(false);
        }
        delete globalThis.$;
    });

    it('renders every looked-up shape and loads the clicked shape as custom', async () => {
        installSummaryContext({
            settings: { microficheModelName: '', microficheGeometry: 'google' },
        });
        dom = installJQueryDom({
            html: `
                <input id="sc_microfiche_model_name" data-sc-setting="microficheModelName" />
                <button id="sc_microfiche_lookup"></button>
                <div id="sc_microfiche_shapes"></div>
            `,
        });
        const { bindUIEvents } = await import('../src/entry/ui-events.js');
        const { gate } = makeForegroundGate();
        bindUIEvents({
            notify: null,
            gate,
            queue: { request: async () => {} },
            manualRunnerDeps: { queue: { isBusy: () => false } },
            preservedApproval: makePreservedApproval({ gate }),
        });
        dom.$('#sc_microfiche_model_name').val('');
        dom.$('#sc_microfiche_lookup').trigger('click');
        const $shapes = dom.$('#sc_microfiche_shapes button[data-sc-microfiche-shape]');
        expect(
            $shapes.map((_index, button) => button.getAttribute('data-sc-microfiche-shape')).get(),
        ).toEqual(['anthropic', 'google', 'openai']);
        $shapes.filter('[data-sc-microfiche-shape="anthropic"]').trigger('click');
        expect(getSettings().microficheGeometry).toBe('custom');
        expect(getSettings().microficheFrameSize).toBe(
            MICROFICHE_GEOMETRY_PRESETS.anthropic.frameSize,
        );
    });

    it('bills preview images at the injected page count, not the image cap', () => {
        const settings = {
            ...defaultSettings,
            memoryMode: MEMORY_MODES.MICROFICHE,
            microficheGeometry: 'anthropic',
            microficheFrameSize: 512,
            microficheImageCap: 80,
            microficheKeepRaw: 0,
        };
        const layers = [[{ text: 'word '.repeat(1200) }]];
        const injection = buildInjection(layers, settings);
        expect(injection.microfiche).not.toBeNull();
        expect(injection.microfiche.imageTexts).toHaveLength(5);
        const noImages = estimateContextPreview(settings, null);
        const preview = estimateContextPreview(settings, injection);
        const billedFrameTokens =
            injection.microfiche.imageTexts.length *
            MICROFICHE_GEOMETRY_PRESETS.anthropic.frameTokenEstimate;
        expect(preview.rawChatMax).toBe(noImages.rawChatMax - billedFrameTokens);
        expect(preview.mainMax).toBe(noImages.mainMax);
        expect(preview.mainMin).toBe(
            noImages.mainMin +
                Math.min(billedFrameTokens, noImages.rawChatMax - noImages.rawChatMin),
        );
        const customInjection = buildInjection(layers, {
            ...settings,
            microficheGeometry: 'custom',
            microficheImageCap: 80,
        });
        expect(customInjection.text).toBe(injection.text);
    });
});

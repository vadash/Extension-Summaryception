import { describe, expect, it } from 'vitest';

import {
    MEMORY_MODES,
    MICROFICHE_GEOMETRY_PRESETS,
    applyMicroficheGeometryPreset,
    applyMicroficheShapeAsCustom,
    defaultSettings,
    lookupModelShapes,
} from '../src/foundation/constants.js';
import { buildInjection } from '../src/core/memory-injection.js';
import { buildMicroficheRawSlice } from '../src/core/microfiche-raw-slice.js';
import { describeMicroficheBilling, estimateContextPreview } from '../src/core/token-budget.js';
import { getChatStore } from '../src/foundation/chat-store.js';
import { getEffectiveSettings, getSettings } from '../src/foundation/settings.js';
import { syncDataSettingElements } from '../src/entry/ui-bind.js';
import {
    createJQueryHarness,
    installSummaryContext,
    makeForegroundGate,
    makeMemoryInjectionWriter,
    makeMessages,
    makePreservedApproval,
    makeSummaryStore,
} from './test-helpers.js';

describe('microfiche panels', () => {
    it('saves the Old Chat Photos toggle on change and restores it on the next sync', async () => {
        installSummaryContext({ settings: { microficheFrozenRawImages: false } });
        globalThis.document = {};
        const dom = createJQueryHarness({
            attributes: {
                '#sc_easy_microfiche_frozen_raw_images': {
                    type: 'checkbox',
                    'data-sc-setting': 'microficheFrozenRawImages',
                },
                '#sc_microfiche_frozen_raw_images': {
                    type: 'checkbox',
                    'data-sc-setting': 'microficheFrozenRawImages',
                },
            },
        });
        globalThis.$ = dom.$;
        const { bindUIEvents } = await import('../src/entry/ui-events.js');
        const { gate } = makeForegroundGate();
        bindUIEvents({
            notify: null,
            gate,
            queue: { request: async () => {} },
            manualRunnerDeps: { queue: { isBusy: () => false } },
            preservedApproval: makePreservedApproval({ gate }),
        });

        for (const id of [
            'sc_easy_microfiche_frozen_raw_images',
            'sc_microfiche_frozen_raw_images',
        ]) {
            const $toggle = dom.element(`#${id}`);
            expect($toggle.prop('checked'), id).toBe(false);
            $toggle.prop('checked', true);
            dom.trigger('change', `#${id}`);
            expect(getSettings().microficheFrozenRawImages, id).toBe(true);
            expect(getEffectiveSettings().microficheFrozenRawImages, id).toBe(true);
            // A later render pass re-reads the saved settings into the control.
            $toggle.prop('checked', false);
            syncDataSettingElements(`#${id}`, getSettings());
            expect($toggle.prop('checked'), id).toBe(true);
        }
        delete globalThis.$;
        delete globalThis.document;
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
        globalThis.document = {};
        const dom = createJQueryHarness();
        const created = [];
        const inner = dom.$;
        globalThis.$ = (target) => {
            const element = inner(target);
            if (typeof target === 'string' && target.startsWith('<button')) {
                created.push(element);
            }
            return element;
        };
        const { bindUIEvents } = await import('../src/entry/ui-events.js');
        const { gate } = makeForegroundGate();
        bindUIEvents({
            notify: null,
            gate,
            queue: { request: async () => {} },
            manualRunnerDeps: { queue: { isBusy: () => false } },
            preservedApproval: makePreservedApproval({ gate }),
        });
        dom.element('#sc_microfiche_model_name').val('');
        dom.trigger('click', '#sc_microfiche_lookup');
        expect(created.map((button) => button.attr('data-sc-microfiche-shape'))).toEqual([
            'anthropic',
            'google',
            'openai',
        ]);
        const anthropicButton = created.find(
            (button) => button.attr('data-sc-microfiche-shape') === 'anthropic',
        );
        dom.trigger('click', '[data-sc-microfiche-shape]', anthropicButton);
        expect(getSettings().microficheGeometry).toBe('custom');
        expect(getSettings().microficheFrameSize).toBe(
            MICROFICHE_GEOMETRY_PRESETS.anthropic.frameSize,
        );
        delete globalThis.$;
        delete globalThis.document;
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

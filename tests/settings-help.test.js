import { afterEach, describe, expect, it } from 'vitest';

import { initSettingsHelp } from '../src/entry/settings-help.js';
import { createJQueryHarness } from './test-helpers.js';

function installHelpDom() {
    globalThis.document = {};
    globalThis.window = {};
    const dom = createJQueryHarness();
    globalThis.$ = dom.$;
    const settings = dom.element('.sc-settings');
    const row = dom
        .$('<label class="checkbox_label sc-toggle-row"></label>')
        .attr('for', 'sc_guard_mask');
    const copy = dom.$('<span class="sc-toggle-copy"></span>');
    const title = dom.$('<span class="sc-toggle-title"></span>').text('Braille Guard Mask');
    const hint = dom
        .$('<small class="sc-hint"></small>')
        .text('Masks whitespace runs on supported models.');
    const status = dom
        .$('<small class="sc-hint sc-guard-model-status"></small>')
        .attr('id', 'sc_guard_mask_model_status')
        .attr('aria-live', 'polite')
        .text('Supported model: Claude-Sonnet-4');
    const control = dom.$('<input type="checkbox" id="sc_guard_mask">');
    copy.append(title).append(hint).append(status);
    row.append(copy).append(control);
    settings.append(row);
    return { control, hint, row, status };
}

describe('settings help', () => {
    afterEach(() => {
        delete globalThis.$;
        delete globalThis.document;
        delete globalThis.window;
    });

    it('keeps the rendered hints and live model status intact', () => {
        const { hint, row, status } = installHelpDom();

        initSettingsHelp();

        expect(hint.isRemoved()).toBe(false);
        expect(hint.text()).toBe('Masks whitespace runs on supported models.');
        expect(status.isRemoved()).toBe(false);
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

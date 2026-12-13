import { afterEach, describe, expect, it } from 'vitest';

import { initSettingsHelp } from '../src/entry/settings-help.js';
import { createJQueryHarness } from './test-helpers.js';

function installHelpDom() {
    globalThis.document = {};
    globalThis.window = {};
    const dom = createJQueryHarness();
    globalThis.$ = dom.$;
    const settings = dom.element('.sc-settings');
    const row = dom.$('<label class="sc-toggle-row"></label>').attr('for', 'sc_guard_mask');
    const copy = dom.$('<span class="sc-toggle-copy"></span>');
    const title = dom.$('<span class="sc-toggle-title"></span>').text('Braille Guard Mask');
    const hint = dom.$('<small class="sc-hint"></small>').text('Old hint');
    const status = dom
        .$('<small class="sc-hint sc-guard-model-status"></small>')
        .attr('id', 'sc_guard_mask_model_status')
        .attr('aria-live', 'polite')
        .text('Supported model: Claude-Sonnet-4');
    copy.append(title).append(hint).append(status);
    row.append(copy);
    settings.append(row);
    return status;
}

describe('settings help dynamic Guard Mask status', () => {
    afterEach(() => {
        delete globalThis.$;
        delete globalThis.document;
        delete globalThis.window;
    });

    it('keeps the live model status when help initializes the Guard row', () => {
        const status = installHelpDom();

        initSettingsHelp();

        expect(status.isRemoved()).toBe(false);
        expect(status.text()).toBe('Supported model: Claude-Sonnet-4');
    });
});

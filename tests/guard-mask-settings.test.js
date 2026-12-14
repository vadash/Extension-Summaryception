import { afterEach, describe, expect, it } from 'vitest';

import {
    GUARD_MASK_COT_MODES,
    SLIDER_LIMITS,
    defaultSettings,
} from '../src/foundation/constants.js';
import { normalizeSettings } from '../src/foundation/settings-normalizer.js';
import { getSettings } from '../src/foundation/settings.js';
import {
    SETTING_SLIDER_SELECTOR,
    syncDataSettingElements,
    syncGuardMaskCotControl,
    syncSliderSettingPairs,
} from '../src/entry/ui-bind.js';
import {
    installJQueryDom,
    installSummaryContext,
    makeForegroundGate,
    makePreservedApproval,
} from './test-helpers.js';

const COT_COUNT = SLIDER_LIMITS.guardMaskCotCount;

const GUARD_COT_HTML = `
    <input type="checkbox" id="sc_guard_mask" data-sc-setting="guardMask" />
    <div id="sc_guard_mask_cot_mode_row">
        <select id="sc_guard_mask_cot_mode" data-sc-setting="guardMaskCotMode">
            <option value="${GUARD_MASK_COT_MODES.AUTO}">Auto</option>
            <option value="${GUARD_MASK_COT_MODES.ON}">On</option>
            <option value="${GUARD_MASK_COT_MODES.OFF}">Off</option>
        </select>
    </div>
    <div id="sc_guard_mask_cot_count_row">
        <input type="range" id="sc_guard_mask_cot_count"
            data-sc-slider-setting="guardMaskCotCount"
            data-sc-partner-input="#sc_guard_mask_cot_count_val"
            min="${COT_COUNT.MIN}" max="${COT_COUNT.MAX}" step="${COT_COUNT.STEP}" />
        <input type="text" id="sc_guard_mask_cot_count_val" />
    </div>
`;

let dom;

/**
 * Install the live settings and a real DOM for the guard controls.
 * @param {object} settings - Stored guard settings for this test.
 * @returns {object} Installed DOM handle.
 */
function installGuardDom(settings) {
    installSummaryContext({ settings });
    dom = installJQueryDom({ html: GUARD_COT_HTML });
    return dom;
}

/**
 * Bind the settings entry against the installed DOM.
 * @returns {Promise<void>}
 */
async function bindGuardSettings() {
    const { bindUIEvents } = await import('../src/entry/ui-events.js');
    bindUIEvents({
        notify: null,
        gate: makeForegroundGate().gate,
        queue: { request: async () => {} },
        manualRunnerDeps: { queue: { isBusy: () => false } },
        preservedApproval: makePreservedApproval(),
    });
}

/** @returns {void} */
afterEach(() => {
    dom?.cleanup();
    dom = undefined;
    delete globalThis.$;
    delete globalThis.document;
});

describe('guard mask Preset CoT settings round-trip', () => {
    it('saves the mode on change and restores it on the next sync', async () => {
        const { $ } = installGuardDom({
            guardMask: true,
            guardMaskCotMode: GUARD_MASK_COT_MODES.AUTO,
            guardMaskCotCount: 2,
        });
        await bindGuardSettings();

        $('#sc_guard_mask_cot_mode').val(GUARD_MASK_COT_MODES.ON).trigger('change');
        expect(getSettings().guardMaskCotMode).toBe(GUARD_MASK_COT_MODES.ON);

        $('#sc_guard_mask_cot_mode').val(GUARD_MASK_COT_MODES.OFF);
        syncDataSettingElements('#sc_guard_mask_cot_mode', getSettings());
        expect($('#sc_guard_mask_cot_mode').val()).toBe(GUARD_MASK_COT_MODES.ON);
    });

    it('saves the count slider on input and restores it on the next sync', async () => {
        const { $ } = installGuardDom({
            guardMask: true,
            guardMaskCotMode: GUARD_MASK_COT_MODES.ON,
            guardMaskCotCount: 2,
        });
        await bindGuardSettings();

        $('#sc_guard_mask_cot_count').val('4').trigger('input');
        expect(getSettings().guardMaskCotCount).toBe(4);

        $('#sc_guard_mask_cot_count').val('1');
        syncSliderSettingPairs(SETTING_SLIDER_SELECTOR, getSettings());
        expect($('#sc_guard_mask_cot_count').val()).toBe('4');
    });

    it('hides the CoT rows while the main mask is off and keeps the stored choice', async () => {
        const { $ } = installGuardDom({
            guardMask: true,
            guardMaskCotMode: GUARD_MASK_COT_MODES.ON,
            guardMaskCotCount: 4,
        });
        await bindGuardSettings();

        $('#sc_guard_mask').prop('checked', false).trigger('change');

        expect(getSettings().guardMask).toBe(false);
        expect($('#sc_guard_mask_cot_mode_row').css('display')).toBe('none');
        expect($('#sc_guard_mask_cot_mode').prop('disabled')).toBe(true);
        expect($('#sc_guard_mask_cot_count').prop('disabled')).toBe(true);
        expect(getSettings().guardMaskCotMode).toBe(GUARD_MASK_COT_MODES.ON);
        expect(getSettings().guardMaskCotCount).toBe(4);
    });

    it('enables the count slider only in on mode', () => {
        const { $ } = installGuardDom({ guardMask: true });

        syncGuardMaskCotControl(true, GUARD_MASK_COT_MODES.AUTO);
        expect($('#sc_guard_mask_cot_mode_row').css('display')).not.toBe('none');
        expect($('#sc_guard_mask_cot_mode').prop('disabled')).toBe(false);
        expect($('#sc_guard_mask_cot_count_row').css('display')).not.toBe('none');
        expect($('#sc_guard_mask_cot_count').prop('disabled')).toBe(true);

        syncGuardMaskCotControl(true, GUARD_MASK_COT_MODES.ON);
        expect($('#sc_guard_mask_cot_count').prop('disabled')).toBe(false);
        expect($('#sc_guard_mask_cot_count_val').prop('disabled')).toBe(false);
    });
});

describe('guard mask and role mask independence', () => {
    const ROLE_HTML = `
        <input type="checkbox" id="sc_guard_mask" data-sc-setting="guardMask" />
        <input type="checkbox" id="sc_mask_user_role_as_assistant"
            data-sc-setting="maskUserRoleAsAssistant" />
        <div id="sc_mask_user_role_mode_row">
            <select id="sc_mask_user_role_mode" data-sc-setting="maskUserRoleMode">
                <option value="keep_last_user">Keep last user</option>
            </select>
        </div>
    `;

    it('leaves Mask User Role and its mode untouched when the Guard Mask toggles', async () => {
        installSummaryContext({
            settings: {
                guardMask: true,
                guardMaskMemory: true,
                guardMaskCotMode: GUARD_MASK_COT_MODES.AUTO,
                maskUserRoleAsAssistant: true,
                maskUserRoleMode: 'keep_last_user',
            },
        });
        dom = installJQueryDom({ html: ROLE_HTML });
        await bindGuardSettings();

        dom.$('#sc_guard_mask').prop('checked', false).trigger('change');

        const { updateUI } = await import('../src/entry/ui.js');
        await updateUI();

        const settings = getSettings();
        expect(settings.guardMask).toBe(false);
        expect(settings.maskUserRoleAsAssistant).toBe(true);
        expect(settings.maskUserRoleMode).toBe('keep_last_user');
        expect(dom.$('#sc_mask_user_role_as_assistant').prop('checked')).toBe(true);
        expect(dom.$('#sc_mask_user_role_mode_row').css('display')).not.toBe('none');
        expect(dom.$('#sc_mask_user_role_mode').prop('disabled')).toBe(false);
    });
});

describe('guard mask Preset CoT normalization', () => {
    /**
     * @param {object} overrides - Stored values under test.
     * @returns {{ settings: object, changed: boolean }}
     */
    function normalize(overrides) {
        const settings = { ...defaultSettings, ...overrides };
        return { settings, changed: normalizeSettings(settings) };
    }

    it('repairs an unknown CoT mode to the auto default', () => {
        const { settings, changed } = normalize({ guardMaskCotMode: 'sometimes' });

        expect(settings.guardMaskCotMode).toBe(GUARD_MASK_COT_MODES.AUTO);
        expect(changed).toBe(true);
    });

    it('keeps a declared CoT mode without a change report', () => {
        const { settings, changed } = normalize({
            guardMaskCotMode: GUARD_MASK_COT_MODES.ON,
            guardMaskCotCount: 3,
        });

        expect(settings.guardMaskCotMode).toBe(GUARD_MASK_COT_MODES.ON);
        expect(settings.guardMaskCotCount).toBe(3);
        expect(changed).toBe(false);
    });

    it('clamps the CoT count into the declared slider bounds', () => {
        expect(normalize({ guardMaskCotCount: 9 }).settings.guardMaskCotCount).toBe(
            SLIDER_LIMITS.guardMaskCotCount.MAX,
        );
        expect(normalize({ guardMaskCotCount: 0 }).settings.guardMaskCotCount).toBe(
            SLIDER_LIMITS.guardMaskCotCount.MIN,
        );
    });
});

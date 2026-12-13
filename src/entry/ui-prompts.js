import { PROMPT_PROFILES } from '../foundation/constants.js';
import { getSettings, saveSettings } from '../foundation/settings.js';

/**
 * @returns {void}
 */
export function bindPromptProfiles() {
    for (const field of PROMPT_PROFILES) {
        bindPromptPresetSelect(field);
        bindPromptTextarea(field);
    }
}

function bindPromptPresetSelect(field) {
    $(document).on('change', field.presetSelect, function () {
        const selected = String($(this).val());
        if (selected !== 'custom' && selected !== field.defaultPreset) {
            $(field.presetSelect).val(field.defaultPreset);
            return;
        }

        const s = getSettings();

        s[field.presetKey] = selected;

        if (selected !== 'custom') {
            const presetText = field.defaultText;
            $(field.textarea).val(presetText);
            s[field.settingKey] = presetText;
        }

        saveSettings();
    });
}

function bindPromptTextarea(field) {
    $(document).on('input change', field.textarea, function () {
        const s = getSettings();
        const currentText = $(this).val();
        s[field.settingKey] = currentText;

        switchPromptFieldToCustom(field, s);
        saveSettings();
    });
}

function switchPromptFieldToCustom(field, settings) {
    if (settings[field.presetKey] === 'custom') {
        return;
    }

    settings[field.presetKey] = 'custom';
    $(field.presetSelect).val('custom');
}

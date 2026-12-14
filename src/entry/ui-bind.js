import { GUARD_MASK_COT_MODES, SLIDER_LIMITS } from '../foundation/constants.js';
import { clampToStep } from '../foundation/utils.js';
import { getSettings, saveSettings } from '../foundation/settings.js';
import { isGuardMaskModelSupported } from '../core/guard-mask.js';
import { formatCompactTokenCount } from '../core/token-count.js';

/**
 * Find the first descendant of $parent matching selector, creating it via
 * make() when absent. ensureChild never places the created node; make()
 * owns its placement.
 * @param {object} $parent jQuery-wrapped search root
 * @param {string} selector jQuery selector for the child to find
 * @param {function(): object} make Called when absent; owns placement of the created node
 * @returns {object} jQuery-wrapped existing or newly created element
 */
export function ensureChild($parent, selector, make) {
    const $existing = $parent.find(selector).first();
    if ($existing.length) {
        return $existing;
    }
    return make();
}

export const SETTING_SLIDER_SELECTOR = 'input[type="range"][data-sc-slider-setting]';

/**
 * @typedef {object} SettingBinding
 * @property {string} key - Settings key to persist.
 * @property {(source: object) => unknown} read - Reads the control value; the read-time normalizer owns bounds enforcement.
 * @property {(settings: ReturnType<typeof getSettings>, value: unknown, source: object) => void} [beforeSave] - Runs after the value lands in settings and before the persist.
 * @property {(settings: ReturnType<typeof getSettings>, value: unknown, source: object) => void} [afterSave] - Runs after the persist.
 */

/**
 * @typedef {object} DataSettingOptions
 * @property {string} [eventName] - DOM event used to persist the setting.
 * @property {(settings: ReturnType<typeof getSettings>, value: unknown, source: object) => void} [beforeSave] - Runs after the value lands in settings and before the persist.
 * @property {(settings: ReturnType<typeof getSettings>, value: unknown, source: object) => void} [afterSave] - Runs after the persist.
 */

/**
 * @typedef {object} SliderSettingBindingOptions
 * @property {(settings: ReturnType<typeof getSettings>, value: number, source: object, key: string) => void} [beforeSave] - Runs after the value lands in settings and before the persist.
 * @property {(settings: ReturnType<typeof getSettings>, value: number, source: object, key: string) => void} [afterSave] - Runs after the persist.
 * @property {(settings: ReturnType<typeof getSettings>, value: number, source: object, key: string) => void} [afterSavePartner] - Runs after the persist when the partner input is the source; defaults to afterSave.
 */

/**
 * Bind a delegated document event that persists one settings value.
 * @param {SettingBinding & { eventName: string, selector: string }} binding
 * @returns {void}
 */
export function bindDocumentSetting(binding) {
    $(document).on(binding.eventName, binding.selector, function () {
        writeSetting(binding, $(this));
    });
}

/**
 * Bind an already-selected element event that persists one settings value.
 * @param {object} $element jQuery-wrapped element
 * @param {SettingBinding & { eventName: string }} binding
 * @returns {void}
 */
export function bindElementSetting($element, binding) {
    $element.on(binding.eventName, () => {
        writeSetting(binding, $element);
    });
}

/**
 * Bind all elements with `data-sc-setting` metadata and initialize their value.
 * @param {string} selector
 * @param {DataSettingOptions} [options]
 * @returns {void}
 */
export function bindDataSettingElements(selector, options = {}) {
    const settings = getSettings();
    $(selector).each(function () {
        const $element = $(this);
        const key = readDataSettingKey($element);
        if (!key) {
            return;
        }
        syncDataSettingElementValue($element, settings, key);
        bindElementSetting($element, {
            eventName: options.eventName || 'input',
            key,
            read: getDataSettingReader($element),
            beforeSave: options.beforeSave,
            afterSave: options.afterSave,
        });
    });
}

/**
 * Sync every declarative settings control from the provided settings object.
 * @param {ReturnType<typeof getSettings>} [settings]
 * @returns {void}
 */
export function syncAllSettingsToDOM(settings = getSettings()) {
    syncDataSettingElements('[data-sc-setting]', settings);
    syncSliderSettingPairs(SETTING_SLIDER_SELECTOR, settings);
}

/**
 * Sync all data-bound elements from the provided settings object.
 * @param {string} selector
 * @param {ReturnType<typeof getSettings>} [settings]
 * @returns {void}
 */
export function syncDataSettingElements(selector, settings = getSettings()) {
    $(selector).each(function () {
        const $element = $(this);
        const key = readDataSettingKey($element);
        if (key) {
            syncDataSettingElementValue($element, settings, key);
        }
    });
}

/**
 * Bind range sliders to paired numeric inputs using data-sc-slider-setting metadata.
 * @param {string} selector
 * @param {SliderSettingBindingOptions} [options]
 * @returns {void}
 */
export function bindSliderSettingPairs(selector = SETTING_SLIDER_SELECTOR, options = {}) {
    const partnerOptions = { ...options, afterSave: options.afterSavePartner ?? options.afterSave };
    for (const binding of collectSliderSettingBindings(selector)) {
        $(document).on('input', binding.sliderSelector, function () {
            writeSliderSetting(binding, $(this), options);
        });

        $(document).on('change blur', binding.partnerSelector, function () {
            writeSliderSetting(binding, $(this), partnerOptions);
        });

        $(document).on('focus', binding.partnerSelector, function () {
            // The partner input shows the compact label; focus swaps in the raw value for editing.
            $(this).val(getSettings()[binding.key]);
        });
    }
}

/**
 * Sync slider pairs from settings using data-sc-slider-setting metadata.
 * @param {string} selector
 * @param {ReturnType<typeof getSettings>} [settings]
 * @returns {void}
 */
export function syncSliderSettingPairs(
    selector = SETTING_SLIDER_SELECTOR,
    settings = getSettings(),
) {
    for (const binding of collectSliderSettingBindings(selector)) {
        syncSliderSettingPair(binding, settings);
    }
}

/**
 * @param {object} $element jQuery-wrapped element
 * @returns {boolean}
 */
export function readChecked($element) {
    return Boolean($element.prop('checked'));
}

/**
 * @param {object} $element jQuery-wrapped element
 * @returns {string}
 */
export function readString($element) {
    return String($element.val() ?? '');
}

/**
 * @param {object} $element jQuery-wrapped element
 * @returns {string}
 */
function readTrimmedString($element) {
    return readString($element).trim();
}

/**
 * @param {object} $element jQuery-wrapped element
 * @returns {number}
 */
function readIntegerOrZero($element) {
    return Number.parseInt(readString($element), 10) || 0;
}

/**
 * @param {object} $element jQuery-wrapped element
 * @returns {string[]}
 */
export function readLines($element) {
    return readString($element)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

function readDataSettingKey($element) {
    return String($element.attr('data-sc-setting') ?? '').trim();
}

function getDataSettingType($element) {
    return String($element.attr('data-sc-type') || 'trimmed-string');
}

function getDataSettingReader($element) {
    if ($element.is(':checkbox')) {
        return readChecked;
    }
    switch (getDataSettingType($element)) {
        case 'number':
            return readIntegerOrZero;
        case 'string':
            return readString;
        case 'lines':
            return readLines;
        case 'trimmed-string':
        default:
            return readTrimmedString;
    }
}

function syncDataSettingElementValue($element, settings, key) {
    if (!(key in settings)) {
        return;
    }
    const value = settings[key];
    if ($element.is(':checkbox')) {
        $element.prop('checked', Boolean(value));
    } else if ($element.is(':radio')) {
        $element.prop('checked', String(value) === String($element.val()));
    } else {
        const fallback = getDataSettingFallback($element);
        const displayValue =
            getDataSettingType($element) === 'lines' && Array.isArray(value)
                ? value.join('\n')
                : value;
        $element.val(displayValue ?? fallback);
    }
}

function getDataSettingFallback($element) {
    const type = getDataSettingType($element);
    const rawFallback = $element.attr('data-sc-fallback');
    if (type === 'number') {
        return Number.parseInt(String(rawFallback ?? '0'), 10) || 0;
    }
    return String(rawFallback ?? '');
}

function collectSliderSettingBindings(selector) {
    const bindings = [];
    $(selector).each(function () {
        const $slider = $(this);
        const key = readSliderSettingKey($slider);
        const partnerSelector = readPartnerInputSelector($slider);
        const sliderSelector = getIdSelector($slider);
        if (!key || !partnerSelector || !sliderSelector) {
            return;
        }
        bindings.push({
            key,
            sliderSelector,
            partnerSelector,
        });
    });
    return bindings;
}

function readSliderSettingKey($element) {
    return String($element.attr('data-sc-slider-setting') ?? '').trim();
}

function readPartnerInputSelector($element) {
    return String($element.attr('data-sc-partner-input') ?? '').trim();
}

function getIdSelector($element) {
    const id = String($element.attr('id') ?? '').trim();
    return id ? `#${id}` : '';
}

function writeSliderSetting(binding, $source, options) {
    const settings = getSettings();
    const value = normalizeSliderValue($source.val(), binding.key);
    settings[binding.key] = value;
    options.beforeSave?.(settings, value, $source, binding.key);
    syncSliderSettingPairs(SETTING_SLIDER_SELECTOR, settings);
    saveSettings();
    options.afterSave?.(settings, value, $source, binding.key);
}

function syncSliderSettingPair(binding, settings) {
    const $slider = $(binding.sliderSelector);
    const value = normalizeSliderValue(settings[binding.key], binding.key);
    $slider.val(value);
    $(binding.partnerSelector).val(formatCompactTokenCount(value));
}

/**
 * Normalize a slider value against the SLIDER_LIMITS bounds declared for its
 * setting. The clamp is a UI affordance; the read-time settings normalizer is
 * the only bounds enforcement.
 * @param {unknown} value
 * @param {string} key Settings key whose SLIDER_LIMITS entry applies
 * @returns {number}
 */
function normalizeSliderValue(value, key) {
    const { MIN, MAX, STEP } = SLIDER_LIMITS[key];
    const parsed = parseSliderInputValue(value, { min: MIN, step: STEP });
    return clampToStep(parsed, MIN, MAX, STEP);
}

function parseSliderInputValue(value, { min, step }) {
    const raw = String(value).trim().toLowerCase();
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) {
        return Number.NaN;
    }
    if (raw.endsWith('k')) {
        return parsed * 1000;
    }
    if (step >= 1000 && parsed > 0 && parsed < min) {
        return parsed * 1000;
    }
    return parsed;
}

/**
 * @param {boolean} enabled
 * @returns {void}
 */
export function syncRoleMaskModeControl(enabled) {
    $('#sc_mask_user_role_mode_row').toggle(enabled);
    $('#sc_mask_user_role_mode').prop('disabled', !enabled);
}

/**
 * Gate the memory mask on the main mask without clearing its stored value, so
 * turning the main mask back on restores the user's memory choice.
 * @param {boolean} enabled
 * @returns {void}
 */
export function syncGuardMaskMemoryControl(enabled) {
    $('#sc_guard_mask_memory').prop('disabled', !enabled);
}

/**
 * Gate the Preset CoT controls on the main mask and the selected mode. The
 * stored mode and count stay untouched, so turning the main mask back on
 * restores the user's choice. The count slider applies only to the on mode.
 * @param {boolean} guardMaskEnabled
 * @param {string} mode
 * @returns {void}
 */
export function syncGuardMaskCotControl(guardMaskEnabled, mode) {
    $('#sc_guard_mask_cot_mode_row').toggle(guardMaskEnabled);
    $('#sc_guard_mask_cot_mode').prop('disabled', !guardMaskEnabled);
    $('#sc_guard_mask_cot_count_row').toggle(guardMaskEnabled);
    const countEnabled = guardMaskEnabled && mode === GUARD_MASK_COT_MODES.ON;
    $('#sc_guard_mask_cot_count').prop('disabled', !countEnabled);
    $('#sc_guard_mask_cot_count_val').prop('disabled', !countEnabled);
}

/**
 * Render the Guard Mask model verdict beside the toggle. Only an empty raw
 * name reads unavailable; any other name is supported or unsupported through
 * the shared predicate, so the line never disagrees with the runtime gate.
 * Reads no chat or settings and writes no setting.
 * @param {unknown} modelName - Active generation model name.
 * @returns {void}
 */
export function syncGuardMaskModelStatus(modelName) {
    const name = String(modelName ?? '');
    const supported = Boolean(name) && isGuardMaskModelSupported(name);
    const status = supported
        ? `Supported model: ${name}`
        : name
          ? `Unsupported model: ${name}`
          : 'Model unavailable';
    $('#sc_guard_mask_model_status')
        .toggleClass('sc-model-supported', supported)
        .toggleClass('sc-model-unsupported', !supported)
        .text(status);
}

/**
 * @param {SettingBinding} binding
 * @param {object} $source jQuery-wrapped source element
 * @returns {void}
 */
function writeSetting(binding, $source) {
    const { key, read, beforeSave, afterSave } = binding;
    const settings = getSettings();
    const value = read($source);
    settings[key] = value;
    beforeSave?.(settings, value, $source);
    saveSettings();
    afterSave?.(settings, value, $source);
}

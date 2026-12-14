import {
    TOAST_TITLE,
    GUARD_MASK_COT_MODES,
    MASK_USER_ROLE_MODES,
    PROMPT_PROFILES,
    applyMemoryModePreset,
    applyMicroficheGeometryPreset,
    applyMicroficheShapeAsCustom,
    lookupModelShapes,
    RECALL_REPEAT_INJECTION_TEMPLATE,
    UI_MODES,
    SLIDER_LIMITS,
    defaultSettings,
} from '../foundation/constants.js';
import { error, warn } from '../foundation/logger.js';
import { clampInteger } from '../foundation/utils.js';
import { selectOff, setComplexity, setEnabled } from '../foundation/operation-mode.js';
import { refreshFull, refreshPreview, refreshUi } from '../foundation/refresh.js';
import { getChatStore } from '../foundation/chat-store.js';
import { getSettings, resetSettingsToDefaults, saveSettings } from '../foundation/settings.js';
import {
    deriveAdvancedEngineTuning,
    enforceRetentionInvariants,
} from '../foundation/settings-normalizer.js';
import { clearChatData } from '../core/chat-data.js';
import { importSummaryceptionMemory } from '../features/memory.js';
import {
    SETTING_SLIDER_SELECTOR,
    bindDataSettingElements,
    bindDocumentSetting,
    bindSliderSettingPairs,
    readChecked,
    readString,
    syncGuardMaskCotControl,
    syncGuardMaskMemoryControl,
    syncRoleMaskModeControl,
} from './ui-bind.js';
import { bindManualRunControls } from './ui-manual-run.js';
import { bindDryRunPreviewButton, initDryRunViewer } from './dryrun-viewer.js';
import { updateSnippetBrowser } from './ui-snippets.js';
import {
    bindPreservedMessageActions,
    syncPreservedMessageActions,
} from './preserved-message-actions.js';

/**
 * @returns {void}
 */
function saveAndRefreshUi() {
    saveSettings();
    refreshFull();
}

/**
 * @param {object} deps
 * @param {import('../core/notify.js').NotifyAdapter} deps.notify - Toastr-backed adapter distributed to core calls.
 * @param {import('../core/foreground-gate.js').ForegroundGate} deps.gate - Foreground Gate the import commit crosses.
 * @param {import('../core/summarizer-queue.js').SummarizerQueue} deps.queue - Summarizer Queue settings changes kick.
 * @param {import('../core/summarizer-engine.js').ManualRunnerDeps} deps.manualRunnerDeps - Engine deps for manual runs and the pause latch.
 * @param {() => unknown} [deps.warmPages] - Writer page warm-up for Dry-Run Preview capture.
 * @param {(pageIndex: number, region?: 'memory' | 'raw') => { dataUrl: string, text: string } | undefined} [deps.resolveMicrofichePage] - Writer page-source reader.
 * @param {import('./outgoing-context.js').OutgoingContextWriter | null} [deps.writer] - Shared Memory Injection writer for the preview transform.
 * @param {{ approve: (request: object) => Promise<object> }} [deps.preservedApproval] - Preserved Message approval transaction.
 * @returns {void}
 */
export function bindUIEvents({
    notify,
    gate,
    queue,
    manualRunnerDeps,
    warmPages,
    resolveMicrofichePage,
    writer,
    preservedApproval,
}) {
    bindModeHandlers(queue);
    bindToggleHandlers(queue);
    bindSliderHandlers();
    bindTextareaHandlers();
    bindClickHandlers(notify, gate);
    bindManualRunControls({ notify, manualRunnerDeps });
    bindPromptProfiles();
    initDryRunViewer({ gate, queue, warmPages, resolveMicrofichePage, writer });
    bindDryRunPreviewButton();
    bindPreservedMessageActions({ gate, queue, preservedApproval });
}

function bindModeHandlers(queue) {
    $(document).on('change', 'input[name="sc_ui_mode"]', function () {
        const mode = String($(this).val());
        if (!(/** @type {string[]} */ (Object.values(UI_MODES)).includes(mode))) {
            return;
        }

        const s = getSettings();
        if (s.uiMode === mode) {
            return;
        }

        if (mode === UI_MODES.OFF) {
            selectOff(s);
        } else {
            setComplexity(s, mode);
        }
        saveAndRefreshUi();
        if (s.enabled) {
            requestAutoSummaryRefresh(queue, 'mode changed');
        }
    });
}

/**
 * @returns {void}
 */
function bindToggleHandlers(queue) {
    $(document).on('change', '#sc_enabled', function () {
        const s = getSettings();
        setEnabled(s, $(this).prop('checked'));
        saveAndRefreshUi();
        if (s.enabled) {
            requestAutoSummaryRefresh(queue, 'enabled');
        }
    });

    // Plain on/off checkboxes: the key lives in data-sc-setting and the
    // element kind supplies the boolean reader. Special toggles stay below.
    const plainToggles = [
        '#sc_debug_mode',
        '#sc_trace_mode',
        '#sc_prompt_input_log_mode',
        '#sc_prompt_output_log_mode',
        '#sc_apply_regex_scripts',
        '#sc_hide_non_text_messages',
        '#sc_strip_chinese_ideographs',
        '#sc_guard_mask',
        '#sc_guard_mask_memory',
    ].join(', ');
    bindDataSettingElements(plainToggles, {
        eventName: 'change',
        afterSave: refreshAfterToggleSave,
    });
    // Microfiche render knobs: the markup declares each key, so the
    // data-attribute engine binds them. Geometry owns a separate change
    // handler below because a named preset stamps the explicit knobs.
    bindDataSettingElements(
        [
            '#sc_microfiche_font',
            '#sc_microfiche_variant',
            '#sc_microfiche_columns',
            '#sc_microfiche_model_name',
            '#sc_microfiche_stopword_dim',
            '#sc_microfiche_frozen_raw_images',
        ].join(', '),
        { eventName: 'change' },
    );

    bindDocumentSetting({
        eventName: 'change',
        selector: '#sc_mask_user_role_as_assistant',
        key: 'maskUserRoleAsAssistant',
        read: readChecked,
        afterSave: (_settings, value) => syncRoleMaskModeControl(Boolean(value)),
    });

    bindGuardMaskCotModeSetting();
    bindDocumentSetting({
        eventName: 'change',
        selector: '#sc_mask_user_role_mode',
        key: 'maskUserRoleMode',
        read: readString,
        beforeSave: (settings, _value, $source) => {
            const mode = String(_value);
            if (!(/** @type {string[]} */ (Object.values(MASK_USER_ROLE_MODES)).includes(mode))) {
                settings.maskUserRoleMode = defaultSettings.maskUserRoleMode;
                $source.val(defaultSettings.maskUserRoleMode);
            }
        },
    });

    $(document).on('change', 'input[name="sc_memory_mode"]', function () {
        const settings = getSettings();
        if (!applyMemoryModePreset(settings, String($(this).val()))) {
            return;
        }
        saveAndRefreshUi();
    });
    $(document).on('change', '#sc_microfiche_geometry', function () {
        const settings = getSettings();
        if (!applyMicroficheGeometryPreset(settings, String($(this).val()))) {
            return;
        }
        saveAndRefreshUi();
    });
    bindCustomPlacementHandlers();
}

/**
 * Mode select for the trailing Preset CoT exemption. Unknown values fall back
 * to the shipped default so the saved mode always names a real mode.
 * @returns {void}
 */
function bindGuardMaskCotModeSetting() {
    bindDocumentSetting({
        eventName: 'change',
        selector: '#sc_guard_mask_cot_mode',
        key: 'guardMaskCotMode',
        read: readString,
        beforeSave: (settings, _value, $source) => {
            const mode = String(_value);
            if (!(/** @type {string[]} */ (Object.values(GUARD_MASK_COT_MODES)).includes(mode))) {
                settings.guardMaskCotMode = defaultSettings.guardMaskCotMode;
                $source.val(defaultSettings.guardMaskCotMode);
            }
        },
        afterSave: (settings) => {
            syncGuardMaskCotControl(Boolean(settings.guardMask), settings.guardMaskCotMode);
            refreshFull();
        },
    });
}

/**
 * Re-sync after a plain toggle save so the injection and visible state match
 * the saved settings. The Memory gate control also follows the main guard.
 * @param {ReturnType<typeof getSettings>} settings
 * @returns {void}
 */
function refreshAfterToggleSave(settings) {
    syncGuardMaskMemoryControl(Boolean(settings.guardMask));
    syncGuardMaskCotControl(Boolean(settings.guardMask), settings.guardMaskCotMode);
    refreshFull();
}

function bindCustomPlacementHandlers() {
    // Position and role are plain selects: the markup declares the key and the
    // fixed option values, so the data-attribute engine binds them directly.
    bindDataSettingElements('#sc_custom_memory_position, #sc_custom_memory_role', {
        eventName: 'change',
        afterSave: refreshFull,
    });
    // Depth clamps to 0..10000 and saves on both input and change, so it stays
    // hand-bound: the engine has no clamped reader or dual-event binding.
    bindDocumentSetting({
        eventName: 'input change',
        selector: '#sc_custom_memory_depth',
        key: 'customMemoryDepth',
        read: ($element) =>
            clampInteger(
                $element.val(),
                SLIDER_LIMITS.customMemoryDepth.MIN,
                SLIDER_LIMITS.customMemoryDepth.MAX,
            ),
        afterSave: refreshFull,
    });
}

function requestAutoSummaryRefresh(queue, reason) {
    void queue
        .request()
        .catch((e) => {
            warn(`Auto summarization request after ${reason} failed:`, e);
        })
        .finally(refreshUi);
}

/**
 * @returns {void}
 */
function bindSliderHandlers() {
    bindSliderSettingPairs(SETTING_SLIDER_SELECTOR, {
        beforeSave: (_settings, _value, _source, key) => enforceRetentionConstraints(key),
        afterSave: refreshPreview,
        afterSavePartner: refreshFull,
    });
}

/**
 * Re-sync slider partner settings in the same tick. Lowering Model context
 * retunes the engine. Lowering Max turns pulls Min turns down with it. The
 * shared invariants keep the retention pairs ordered and capped.
 * @param {string} changedKey - data-sc-setting key of the slider that changed
 * @returns {void}
 */
function enforceRetentionConstraints(changedKey) {
    const s = getSettings();
    if (changedKey === 'advancedModelContext') {
        deriveAdvancedEngineTuning(s);
    }
    if (changedKey === 'maxSummaryTurns' && s.maxSummaryTurns < s.minSummaryTurns) {
        s.minSummaryTurns = s.maxSummaryTurns;
    }
    enforceRetentionInvariants(s);
}

/**
 * Bind handlers for non-prompt textarea settings.
 * @returns {void}
 */
function bindTextareaHandlers() {
    // Strip patterns: the markup declares the key and the "lines" type, so the
    // data-attribute engine binds them.
    bindDataSettingElements('#sc_strip_patterns', { eventName: 'change' });
    bindDocumentSetting({
        eventName: 'change',
        selector: '#sc_injection_template',
        key: 'injectionTemplate',
        read: readString,
    });
}

/**
 * Import summary memory from a JSON file.
 *
 * The file input is ephemeral and never enters the live DOM, so it needs no
 * cleanup after the read.
 * @param {import('../core/notify.js').NotifyAdapter} notify - Toastr-backed adapter for the import commit.
 * @returns {void}
 */
function triggerImport(notify, gate) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async (e) => {
        const target = /** @type {HTMLInputElement} */ (e.target);
        const file = target.files?.[0];
        if (!file) {
            return;
        }
        try {
            const text = await file.text();
            const data = JSON.parse(text);
            const outcome = await importSummaryceptionMemory(data, { notify, gate });
            if (outcome.status === 'invalid') {
                toastr.error('Invalid file format.');
                return;
            }
            if (outcome.status === 'failed') {
                toastr.error('Import failed - check console.');
                return;
            }
            toastr.success(`Memory imported. ${outcome.count} snippets loaded.`, TOAST_TITLE, {
                timeOut: 4000,
            });
        } catch (err) {
            error(err);
            toastr.error('Import failed - check console.');
        }
    };
    input.click();
}

/**
 * @returns {void}
 */
function onResetDefaults() {
    if (
        !confirm(
            'Reset all Advanced Settings to defaults?\n\n' +
                'This will reset sliders, stock prompts, injection template, and strip patterns.\n' +
                'It will NOT clear your summary memory, connection settings, selected memory mode, or custom prompt fields.',
        )
    ) {
        return;
    }

    resetSettingsToDefaults();

    saveAndRefreshUi();
    toastr.success(
        'Advanced settings reset to defaults. Memory mode, connection settings, and summary memory were preserved.',
        TOAST_TITLE,
        { timeOut: 4000 },
    );
}

/**
 * @param {import('../core/notify.js').NotifyAdapter} notify - Toastr-backed adapter for the import commit.
 * @param {import('../core/foreground-gate.js').ForegroundGate} gate - Foreground Gate the import commit crosses.
 * @returns {void}
 */
function bindClickHandlers(notify, gate) {
    bindMemoryClickHandlers(notify, gate);
    bindMicroficheClickHandlers();
    bindTemplateClickHandlers();
}

/**
 * Memory buttons: clear, refresh preview, export, import, and reset defaults.
 * @param {import('../core/notify.js').NotifyAdapter} notify - Toastr-backed adapter for the import commit.
 * @param {import('../core/foreground-gate.js').ForegroundGate} gate - Foreground Gate the import commit crosses.
 * @returns {void}
 */
function bindMemoryClickHandlers(notify, gate) {
    $(document).on('click', '#sc_clear_memory', async function () {
        if (!confirm('Clear ALL Summaryception memory for this chat and unghost all messages?')) {
            return;
        }

        try {
            await clearChatData();
            toastr.success('Memory cleared & messages unghosted.', TOAST_TITLE, {
                timeOut: 2000,
            });
        } catch (e) {
            error('Clear memory failed:', e);
            toastr.error(
                'Clear failed. Open F12 and update Summaryception if this repeats.',
                TOAST_TITLE,
                { timeOut: 8000 },
            );
        } finally {
            syncPreservedMessageActions();
        }
    });

    $(document).on('click', '#sc_refresh_preview', () => refreshUi());

    $(document).on('click', '#sc_export', function () {
        const store = getChatStore();
        const blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `summaryception_${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toastr.success('Memory exported', TOAST_TITLE);
    });

    $(document).on('click', '#sc_import', () => triggerImport(notify, gate));

    $(document).on('click', '#sc_reset_defaults', onResetDefaults);
}

/**
 * Microfiche model lookup and shape selection.
 * @returns {void}
 */
function bindMicroficheClickHandlers() {
    $(document).on('click', '#sc_microfiche_lookup', () => {
        const query = String($('#sc_microfiche_model_name').val() ?? '');
        const shapes = lookupModelShapes(query);
        const $results = $('#sc_microfiche_shapes');
        $results.empty();
        if (shapes.length === 0) {
            $results.append($('<small class="sc-hint">No matching shape.</small>'));
            return;
        }
        for (const shape of shapes) {
            $results.append(
                $('<button type="button" class="menu_button"></button>')
                    .attr('data-sc-microfiche-shape', shape.preset)
                    .text(shape.label),
            );
        }
    });

    $(document).on('click', '[data-sc-microfiche-shape]', function () {
        const settings = getSettings();
        if (
            !applyMicroficheShapeAsCustom(
                settings,
                String($(this).attr('data-sc-microfiche-shape')),
            )
        ) {
            return;
        }
        saveAndRefreshUi();
    });
}

/**
 * Injection Wrapper Template buttons: recall-repeat insert and default restore.
 * @returns {void}
 */
function bindTemplateClickHandlers() {
    $(document).on('click', '#sc_insert_recall_template', function () {
        if (
            !confirm(
                'Replace the current Injection Wrapper Template with the recall-repeat sample?',
            )
        ) {
            return;
        }
        $('#sc_injection_template').val(RECALL_REPEAT_INJECTION_TEMPLATE).trigger('change');
        toastr.success('Recall-repeat template inserted.', TOAST_TITLE);
    });

    $(document).on('click', '#sc_restore_injection_template', function () {
        if (!confirm('Restore the default Injection Wrapper Template?')) {
            return;
        }
        $('#sc_injection_template').val(defaultSettings.injectionTemplate).trigger('change');
        toastr.success('Default injection template restored.', TOAST_TITLE);
    });
}

const SETTINGS_TAB_STORAGE_KEY = 'summaryception.activeSettingsTab';

/**
 * Initialize settings tab navigation and start each page load on Status.
 * @returns {void}
 */
export function initSettingsTabs() {
    activateSettingsTab('status');
    activatePromptPane('layer0');

    $(document).on('click', '.sc-tab-button', function () {
        const tabName = String($(this).data('sc-tab') || '');
        if (!tabName) {
            return;
        }
        activateSettingsTab(tabName);
        storeSettingsTab(tabName);
    });

    $(document).on('click', '.sc-prompt-segment-button', function () {
        const paneName = String($(this).data('sc-prompt-tab') || '');
        if (!paneName) {
            return;
        }
        activatePromptPane(paneName);
    });
}

/**
 * Store the active settings tab for this browser session.
 * @param {string} tabName
 * @returns {void}
 */
function storeSettingsTab(tabName) {
    try {
        sessionStorage.setItem(SETTINGS_TAB_STORAGE_KEY, tabName);
    } catch (_e) {
        // Hardened browser contexts can block session storage.
    }
}

/**
 * @param {{ buttonClass: string, buttonAttr: string, panelClass: string, panelAttr: string }} group
 * @param {string} name - Target tab or pane name
 * @returns {void}
 */
function activateTabGroup({ buttonClass, buttonAttr, panelClass, panelAttr }, name) {
    const targetButton = $(`${buttonClass}[data-${buttonAttr}="${name}"]`);
    const targetPanel = $(`${panelClass}[data-${panelAttr}="${name}"]`);
    if (!targetButton.length || !targetPanel.length) {
        return;
    }

    $(buttonClass).removeClass('active').attr('aria-selected', 'false');
    targetButton.addClass('active').attr('aria-selected', 'true');
    $(panelClass).removeClass('active').attr('hidden', true);
    targetPanel.addClass('active').removeAttr('hidden');
}

/**
 * @param {string} tabName
 * @returns {void}
 */
function activateSettingsTab(tabName) {
    activateTabGroup(
        {
            buttonClass: '.sc-tab-button',
            buttonAttr: 'sc-tab',
            panelClass: '.sc-tab-panel',
            panelAttr: 'sc-panel',
        },
        tabName,
    );
    if (tabName === 'memory') {
        updateSnippetBrowser();
    }
}

/**
 * @param {string} paneName
 * @returns {void}
 */
function activatePromptPane(paneName) {
    activateTabGroup(
        {
            buttonClass: '.sc-prompt-segment-button',
            buttonAttr: 'sc-prompt-tab',
            panelClass: '.sc-prompt-pane',
            panelAttr: 'sc-prompt-panel',
        },
        paneName,
    );
}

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

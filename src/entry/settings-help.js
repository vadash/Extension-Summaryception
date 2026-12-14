import { clampNumericSetting } from '../foundation/numeric.js';
import { ensureChild } from './ui-dom.js';

const HELP_EVENT_NS = '.summaryceptionSettingsHelp';
const HELP_TOOLTIP_ID = 'sc_help_tooltip';
const HELP_TARGET_SELECTOR = '.sc-help-target';
const HELP_ICON_SELECTOR = '.sc-help-icon';
const HELP_HINT_SELECTOR = '.sc-hint';
const HELP_ROW_SELECTOR = '.sc-toggle-row, .sc-row, .sc-setting-row, .sc-mode-card';
const HELP_CONTROL_SELECTOR = 'input, select, textarea';
const HELP_FOCUS_SELECTOR = [
    '.sc-help-target',
    '.sc-help-target input',
    '.sc-help-target select',
    '.sc-help-target textarea',
].join(', ');
const HELP_TOOLTIP_DELAY_MS = 500;

let helpTooltipTimer = null;

/**
 * Adds help icons, tooltips, and accessible descriptions to settings hints.
 * @returns {void}
 */
export function initSettingsHelp() {
    const $settings = $('.sc-settings').last();
    if (!$settings.length) {
        return;
    }

    annotateHelpHints($settings);

    const $tooltip = getHelpTooltip($settings);
    bindHelpTooltip($settings, $tooltip);
}

function annotateHelpHints($settings) {
    const rows = new Map();

    $settings.find(HELP_HINT_SELECTOR).each(function () {
        const $hint = $(this);
        if (isDynamicHint($hint) || !getHintText($hint)) {
            return;
        }

        const $label = $hint.closest('label');
        if (!$label.length) {
            return;
        }

        const $row = resolveHelpTarget($label);
        const grouped = rows.get($row[0]);
        if (grouped) {
            grouped.hints.push($hint);
            return;
        }
        rows.set($row[0], { $row, $label, hints: [$hint] });
    });

    for (const { $row, $label, hints } of rows.values()) {
        annotateRow($row, $label, hints);
    }
}

function annotateRow($row, $label, hints) {
    $row.addClass('sc-help-target');
    ensureChild($row, HELP_ICON_SELECTOR, () => {
        const $icon = $('<span class="sc-help-icon fa-solid fa-circle-question"></span>').attr(
            'aria-hidden',
            'true',
        );
        const $title = getTitleTarget($row, $label);
        return $title.length ? $icon.insertAfter($title) : $icon.appendTo($label);
    });

    const descriptionIds = hints.map((hint, index) => ensureHintId(hint, $label, index));
    $row.find(HELP_CONTROL_SELECTOR).each(function () {
        addDescribedBy($(this), descriptionIds);
    });
}

function resolveHelpTarget($label) {
    const $row = $label.closest(HELP_ROW_SELECTOR);
    return $row.length ? $row : $label;
}

function getTitleTarget($row, $label) {
    const $toggleTitle = $row.find('.sc-toggle-title').first();
    return $toggleTitle.length ? $toggleTitle : $label.children('span').first();
}

function ensureHintId($hint, $label, index) {
    const existing = $hint.attr('id');
    if (existing) {
        return String(existing);
    }

    const controlId =
        $label.attr('for') || $label.find(HELP_CONTROL_SELECTOR).first().attr('id') || 'setting';
    const id = `sc_help_hint_${String(controlId).replaceAll(/[^a-z0-9_-]/gi, '_')}_${index + 1}`;
    $hint.attr('id', id);
    return id;
}

function addDescribedBy($control, descriptionIds) {
    const existing = String($control.attr('aria-describedby') || '')
        .split(/\s+/)
        .filter(Boolean);
    for (const descriptionId of descriptionIds) {
        if (!existing.includes(descriptionId)) {
            existing.push(descriptionId);
        }
    }
    $control.attr('aria-describedby', existing.join(' '));
}

function isDynamicHint($hint) {
    return Boolean($hint.attr('aria-live'));
}

function getHintText($hint) {
    return String($hint.text() || '').trim();
}

function getHintTexts($target) {
    const texts = [];
    $target.find(HELP_HINT_SELECTOR).each(function () {
        const $hint = $(this);
        if (isDynamicHint($hint)) {
            return;
        }
        const text = getHintText($hint);
        if (text) {
            texts.push(text);
        }
    });
    return texts;
}

function getHelpTitle($target) {
    const $toggleTitle = $target.find('.sc-toggle-title').first();
    if ($toggleTitle.length) {
        return String($toggleTitle.text() || '').trim();
    }

    const $label = $target.is('label') ? $target : $target.find('label').first();
    if (!$label.length) {
        return '';
    }
    const $title = $label.children('span').first();
    return $title.length ? String($title.text() || '').trim() : '';
}

/**
 * The tooltip uses fixed positioning, so the coordinates are viewport-relative.
 * @param {object} p
 * @param {{left: number, right: number, top: number, bottom: number}} p.anchorRect
 * @param {{left: number, right: number}} p.settingsRect
 * @param {number} p.tooltipWidth
 * @param {number} p.tooltipHeight
 * @param {number} p.viewportWidth
 * @param {number} p.viewportHeight
 * @returns {{left: number, top: number}}
 */
function calculateHelpTooltipPosition({
    anchorRect,
    settingsRect,
    tooltipWidth,
    tooltipHeight,
    viewportWidth,
    viewportHeight,
}) {
    const minLeft = Math.max(8, settingsRect.left + 6);
    const maxLeft = Math.max(
        minLeft,
        Math.min(viewportWidth - tooltipWidth - 8, settingsRect.right - tooltipWidth - 6),
    );
    let top = anchorRect.bottom + 6;

    if (top + tooltipHeight > viewportHeight - 8) {
        top = anchorRect.top - tooltipHeight - 6;
    }

    return {
        left: clampNumericSetting(anchorRect.left, {
            fallback: minLeft,
            min: minLeft,
            max: maxLeft,
        }),
        top: clampNumericSetting(top, {
            fallback: 8,
            min: 8,
            max: Math.max(8, viewportHeight - tooltipHeight - 8),
        }),
    };
}

function getHelpTooltip($settings) {
    $settings.children('.sc-help-tooltip').remove();

    let $tooltip = $(`#${HELP_TOOLTIP_ID}`).first();
    if ($tooltip.length) {
        return $tooltip.empty();
    }

    $tooltip = $('<div class="sc-help-tooltip" role="tooltip"></div>').attr('aria-hidden', 'true');
    $tooltip.attr('id', HELP_TOOLTIP_ID).appendTo('body');
    return $tooltip;
}

function bindHelpTooltip($settings, $tooltip) {
    $settings.off(HELP_EVENT_NS);
    $(document).off(HELP_EVENT_NS);
    $(window).off(HELP_EVENT_NS);
    clearTooltipTimer();

    const hide = () => {
        clearTooltipTimer();
        hideTooltip($tooltip);
    };

    $settings.on(`mouseenter${HELP_EVENT_NS}`, HELP_ICON_SELECTOR, function () {
        clearTooltipTimer();
        const icon = this;
        helpTooltipTimer = setTimeout(() => {
            helpTooltipTimer = null;
            const $target = getHelpTarget($(icon));
            showTooltip($settings, $tooltip, $target, icon);
        }, HELP_TOOLTIP_DELAY_MS);
    });
    $settings.on(`mouseleave${HELP_EVENT_NS}`, HELP_ICON_SELECTOR, hide);
    $settings.on(`focusin${HELP_EVENT_NS}`, HELP_FOCUS_SELECTOR, function () {
        clearTooltipTimer();
        const $target = getHelpTarget($(this));
        const icon = $target.find(HELP_ICON_SELECTOR).first()[0];
        showTooltip($settings, $tooltip, $target, icon || this);
    });
    $settings.on(`focusout${HELP_EVENT_NS}`, HELP_FOCUS_SELECTOR, hide);
    $settings.on(`click${HELP_EVENT_NS}`, '.sc-tab-button, .sc-prompt-segment-button', hide);
    $settings.on(`scroll${HELP_EVENT_NS}`, hide);
    $(window).on(`scroll${HELP_EVENT_NS} resize${HELP_EVENT_NS}`, hide);
    $(document).on(`keydown${HELP_EVENT_NS}`, (event) => {
        if (event.key === 'Escape') {
            hide();
        }
    });
}

function clearTooltipTimer() {
    if (helpTooltipTimer !== null) {
        clearTimeout(helpTooltipTimer);
        helpTooltipTimer = null;
    }
}

function getHelpTarget($element) {
    if ($element.is(HELP_TARGET_SELECTOR)) {
        return $element;
    }
    const $target = $element.closest(HELP_TARGET_SELECTOR);
    return $target.length ? $target : $element;
}

function showTooltip($settings, $tooltip, $target, anchor) {
    const hintTexts = getHintTexts($target);
    if (!hintTexts.length) {
        return;
    }

    // The tooltip renders invisibly so positionTooltip can measure its real size first.
    $tooltip.empty();
    const title = getHelpTitle($target);
    if (title) {
        $tooltip.append($('<div class="sc-help-tooltip-title"></div>').text(title));
    }
    $tooltip
        .append($('<div class="sc-help-tooltip-body"></div>').text(hintTexts.join(' ')))
        .attr('aria-hidden', 'false')
        .css({ display: 'block', visibility: 'hidden' });

    positionTooltip($settings, $tooltip, anchor);
    $tooltip.css('visibility', 'visible');
}

function hideTooltip($tooltip) {
    $tooltip.attr('aria-hidden', 'true').hide();
}

function positionTooltip($settings, $tooltip, anchor) {
    const anchorRect = anchor.getBoundingClientRect();
    const settingsRect = $settings[0].getBoundingClientRect();
    const tooltipWidth = $tooltip.outerWidth() || 280;
    const tooltipHeight = $tooltip.outerHeight() || 80;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 320;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 480;
    const position = calculateHelpTooltipPosition({
        anchorRect,
        settingsRect,
        tooltipWidth,
        tooltipHeight,
        viewportWidth,
        viewportHeight,
    });

    $tooltip.css({
        left: `${position.left}px`,
        top: `${position.top}px`,
    });
}

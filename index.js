/**
 * Summaryception - Layered Recursive Summarization for SillyTavern
 *
 * NON-DESTRUCTIVE: Uses SillyTavern's native /hide and /unhide commands
 * to exclude summarized messages from LLM context while keeping them
 * fully visible and readable in the chat UI.
 *
 * AGPL-3.0
 */

import { LOG_PREFIX } from './src/foundation/constants.js';
import {
    canInlineImages as probeCanInlineImages,
    getChat,
    getContext,
    isGeneratingFlagSet,
    saveChat,
    saveMetadata,
} from './src/foundation/context.js';
import { getChatStore, saveChatStore } from './src/foundation/chat-store.js';
import { initChatPersistence } from './src/core/persist-state.js';
import { initRefreshPort, refreshPreview, refreshUi } from './src/foundation/refresh.js';
import { getEffectiveSettings, getSettings } from './src/foundation/settings.js';
import { buildUiInjection } from './src/entry/ui.js';
import { initSnippetBrowser } from './src/entry/ui-snippets.js';
import { createSummarizerQueue } from './src/core/summarizer-queue.js';
import { createSummarizerDispatch } from './src/core/summarizer-request.js';
import { createContinuityAuditor } from './src/core/continuity-audit.js';
import { createForegroundGate } from './src/core/foreground-gate.js';
import { createUsageLedger } from './src/core/summarizer-usage.js';
import { createToastrNotifyAdapter } from './src/entry/ui-dialogs.js';
import { syncLLMContextPreview, syncMicroficheBilling, updateUI } from './src/entry/ui.js';
import { bindUIEvents } from './src/entry/ui-events.js';
import { initConnectionUI } from './src/entry/ui-connection.js';
import { initSettingsHelp } from './src/entry/settings-help.js';
import { initSettingsTabs } from './src/entry/ui-tabs.js';
import { createMemoryInjectionWriter } from './src/features/injection.js';
import { loadMicroficheFonts } from './src/core/microfiche-pages.js';
import { updateContinuityInjection } from './src/features/continuity-injection.js';
import { updateContinuityMarker } from './src/entry/continuity-marker.js';
import {
    bindPromptFreezeRecoveryEvents,
    onAppReady,
    onChatChanged,
    onChatCompletionPromptReady,
    onGenerateAfterData,
    onGenerationEnded,
    onGenerationStarted,
    onMessageReceived,
} from './src/entry/events.js';
import { registerSlashCommands } from './src/entry/commands.js';
import { getChatIdentity } from './src/core/summarizer-snapshot.js';
import { createPreservedMessageApproval } from './src/core/preserved-messages.js';

(async function init() {
    const ctx = getContext();
    const { eventSource, event_types: eventTypes, renderExtensionTemplateAsync } = ctx;
    if (!eventSource || !eventTypes || typeof renderExtensionTemplateAsync !== 'function') {
        throw new Error('Summaryception requires SillyTavern extension rendering and event APIs.');
    }

    // Chat Persistence is the one root-initialized holder (ADR-0031).
    initChatPersistence({ saveChat, saveMetadata });
    getSettings();
    // The gate's requeue reads the queue lazily; the queue is built next.
    // Microfiche renders on a document canvas so the page source captures the
    // same laid-out pixels the main LLM receives. The bitmap fonts load once
    // here because the draw path is synchronous.
    await loadMicroficheFonts();
    const writer = createMemoryInjectionWriter({
        canvasFactory: (width, height) => {
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx =
                /** @type {{ fillStyle: string, fillRect: (x: number, y: number, w: number, h: number) => void }} */ (
                    canvas.getContext('2d')
                );
            return { canvas, ctx };
        },
    });
    const gate = createForegroundGate({
        reassertInjection: writer.reassert,
        requeue: () => {
            void queue.request();
        },
    });
    const notify = createToastrNotifyAdapter();
    const usage = createUsageLedger();
    const dispatch = createSummarizerDispatch({ usage });
    const microficheHost = {
        get canInlineImages() {
            return probeCanInlineImages();
        },
    };
    const queue = createSummarizerQueue({
        gate,
        notify,
        dispatch,
        usage,
        microficheHost,
        getSealedPlans: writer.getSealedPlans,
    });
    const preservedApproval = createPreservedMessageApproval({
        getChat,
        getChatStore,
        getEffectiveSettings,
        getContext,
        getChatIdentity,
        isGenerating: isGeneratingFlagSet,
        gate,
        queue,
        saveChatStore,
    });
    const manualRunnerDeps = {
        queue,
        refreshUi,
        withRun: usage.withRun,
        gate,
        dispatch: dispatch.call,
        microficheHost,
    };
    const continuityAuditor = createContinuityAuditor({
        dispatch: dispatch.call,
        saveChatStore,
        refreshPreview,
        getChat,
    });
    initRefreshPort({
        // Every prompt-affecting effect enters through the Foreground Gate
        // (ADR-0016); mid-generation requests queue until the freeze lifts.
        updateInjection: (options) => {
            void gate.runEffect({
                kind: 'injection-refresh',
                apply: () => {
                    writer.update(options);
                    return true;
                },
            });
        },
        updateContinuityInjection: () => {
            void gate.runEffect({
                kind: 'continuity-refresh',
                apply: () => {
                    updateContinuityInjection({ rerollTail: gate.isRerollTail() });
                    return true;
                },
            });
        },
        updateContinuityMarker,
        updateUI: () => updateUI(writer.getSealedPlans()),
        updatePreview: () => {
            const settings = getEffectiveSettings();
            const injection = buildUiInjection(getChatStore(), settings, writer.getSealedPlans());
            syncLLMContextPreview(injection, settings);
            syncMicroficheBilling(injection, settings);
        },
    });
    initSnippetBrowser({ notify, gate, queue, dispatch, usage });

    const html = await renderExtensionTemplateAsync(
        'third-party/Extension-Summaryception',
        'settings',
        {},
    );
    $('#extensions_settings2').append(html);

    initSettingsHelp();
    bindUIEvents({
        notify,
        gate,
        queue,
        manualRunnerDeps,
        preservedApproval,
        warmPages: writer.update,
        resolveMicrofichePage: writer.resolveMicrofichePage,
        writer,
    });
    bindPromptFreezeRecoveryEvents({ gate });
    initSettingsTabs();
    initConnectionUI();
    await writer.registerMacro();

    eventSource.on(eventTypes.MESSAGE_RECEIVED, (messageIndex, type) =>
        onMessageReceived(/** @type {number} */ (messageIndex), {
            notify,
            type,
            auditor: continuityAuditor,
            queue,
            gate,
        }),
    );
    eventSource.on(eventTypes.CHAT_CHANGED, () =>
        onChatChanged({
            gate,
            queue,
            resetMicrofichePages: writer.resetMicrofichePages,
            getSealedPlans: writer.getSealedPlans,
        }),
    );
    eventSource.on(eventTypes.GENERATION_STARTED, (...args) =>
        onGenerationStarted(args, { gate, queue }),
    );
    if (eventTypes.GENERATE_AFTER_DATA) {
        eventSource.on(eventTypes.GENERATE_AFTER_DATA, (generateData, dryRun) =>
            onGenerateAfterData(generateData, dryRun, { writer }),
        );
    }
    if (eventTypes.GENERATION_ENDED) {
        eventSource.on(eventTypes.GENERATION_ENDED, () => onGenerationEnded({ gate, queue }));
    }
    if (eventTypes.GENERATION_STOPPED) {
        eventSource.on(eventTypes.GENERATION_STOPPED, () => onGenerationEnded({ gate, queue }));
    }
    if (eventTypes.CHAT_COMPLETION_PROMPT_READY) {
        eventSource.on(eventTypes.CHAT_COMPLETION_PROMPT_READY, (eventData, dryRun) =>
            onChatCompletionPromptReady(eventData, dryRun, {
                resolveMicrofichePage: writer.resolveMicrofichePage,
            }),
        );
    }
    registerSlashCommands();

    eventSource.on(eventTypes.APP_READY, async () => {
        await onAppReady({ gate, queue, getSealedPlans: writer.getSealedPlans });
        console.log(LOG_PREFIX, 'loaded. Connection Settings available');
    });
})();

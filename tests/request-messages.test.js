import { describe, expect, it, vi } from 'vitest';
import { buildSummarizerPipelineInput } from '../src/core/summarizer-request.js';
import { EXECUTION_TRIGGER_L0, EXECUTION_TRIGGER_PROMO } from '../src/foundation/prompt-parts.js';
import {
    LAYER0_RECALL_TASKS,
    PROMOTION_RECALL_TASKS,
    RECALL_COMPLIANCE,
} from '../src/foundation/prompt-constants.js';
import { installSummaryContext, makeSummarySettings } from './test-helpers.js';
import { logLlmAttemptTransaction } from '../src/core/request-runner.js';
import { sendViaDefault, sendViaProfile } from '../src/core/connection.js';
import { MODULE_NAME } from '../src/foundation/constants.js';

describe('request-messages', () => {
    /** Last non-empty line of a message. */
    function lastLine(text) {
        const lines = String(text).trimEnd().split('\n');
        return lines[lines.length - 1].trim();
    }

    async function assemble({ settings, metadata } = {}) {
        installSummaryContext();
        return await buildSummarizerPipelineInput({
            storyTxt: 'PASSAGE BODY',
            contextStr: 'PRIOR BODY',
            metadata: metadata ?? { kind: 'layer0', sourceRange: [12, 34] },
            settings: settings ?? makeSummarySettings(),
        });
    }

    describe('summarizer request messages', () => {
        it('assembles a static system message, a payload message, and a recall message', async () => {
            const request = await assemble();

            expect(typeof request.systemPrompt).toBe('string');
            expect(request.systemPrompt).toContain('<role>');
            expect(request.systemPrompt).toContain('<out>');
            expect(request.systemPrompt).toContain('<task>');
            expect(request.systemPrompt).toContain('<rules>');
            expect(request.systemPrompt).not.toContain('<in>');

            const promotion = await assemble({ metadata: { kind: 'promotion', layerIndex: 0 } });
            for (const prompt of [request.systemPrompt, promotion.systemPrompt]) {
                expect(prompt).toContain('<example>');
                expect(prompt.indexOf('<example>')).toBeGreaterThan(prompt.indexOf('</rules>'));
            }

            expect(request.prompt).toContain('<in>');
            expect(request.prompt).toContain('PASSAGE BODY');
            expect(request.prompt).toContain('PRIOR BODY');
            expect(request.prompt).not.toContain('<out>');
            expect(request.prompt).not.toContain('<task>');

            expect(request.recall).toContain('<recall>');
            expect(lastLine(request.recall)).toBe(EXECUTION_TRIGGER_L0);
            expect(lastLine(request.repairRecall)).toBe(EXECUTION_TRIGGER_L0);
            expect(request.repairRecall).not.toBe(request.recall);
        });

        it('keeps the system message identical across calls that differ in sentence cap and repair state', async () => {
            const small = await assemble({
                settings: makeSummarySettings({ layer0SummaryTokenTarget: 200 }),
            });
            const large = await assemble({
                settings: makeSummarySettings({ layer0SummaryTokenTarget: 2000 }),
                metadata: {
                    kind: 'layer0',
                    sourceRange: [5, 9],
                    promotionRepair: { reason: 'too-long', outputTokens: 900, hardMaxTokens: 300 },
                },
            });

            expect(large.systemPrompt).toBe(small.systemPrompt);
            expect(large.recall).not.toBe(small.recall);
        });

        it('places the compliance pair verbatim at the head of the recall block inside its tag', async () => {
            const request = await assemble();
            const openIndex = request.recall.indexOf('<recall>');
            const complianceIndex = request.recall.indexOf(RECALL_COMPLIANCE);

            expect(openIndex).toBeGreaterThan(-1);
            expect(complianceIndex).toBeGreaterThan(openIndex);
            expect(request.recall.indexOf('</recall>')).toBeGreaterThan(complianceIndex);
        });

        it('renders one compact numbered recall task for each family', async () => {
            const layer0 = await assemble();
            const promotion = await assemble({ metadata: { kind: 'promotion', layerIndex: 0 } });

            const numbered = (text) =>
                text
                    .split('\n')
                    .map((line) => line.trim())
                    .filter((line) => /^\d+\.\s/.test(line));

            const layer0Lines = numbered(layer0.recall);
            const promotionLines = numbered(promotion.recall);
            expect(layer0Lines).toHaveLength(LAYER0_RECALL_TASKS.length);
            expect(promotionLines).toHaveLength(PROMOTION_RECALL_TASKS.length);
            expect(layer0Lines).toHaveLength(1);
            expect(promotionLines).toHaveLength(1);
            for (const [index, line] of layer0Lines.entries()) {
                expect(line.startsWith(`${index + 1}.`)).toBe(true);
            }
            expect(lastLine(promotion.recall)).toBe(EXECUTION_TRIGGER_PROMO);
        });

        it('renders the sentence cap in the recall limits and leaves the payload number-free', async () => {
            const request = await assemble({
                settings: makeSummarySettings({ layer0SummaryTokenTarget: 200 }),
            });

            expect(request.recall).toContain('limits:');
            expect(request.recall).toMatch(/<narrative>: write at most \d+ sentences\./);
            expect(request.prompt).not.toMatch(/at most \d+ sentences/);
        });

        it('keeps the source range and budget hint in the payload message', async () => {
            const request = await assemble();
            const payload = request.prompt;

            expect(payload).toContain('chat messages 12-34');
            expect(payload).toContain('<budget>');
            expect(payload.indexOf('<budget>')).toBeLessThan(payload.indexOf('</budget>'));
            expect(request.recall).not.toContain('chat messages 12-34');
            expect(request.recall).not.toContain('<budget>');
        });

        it('carries an edited custom recall body into the recall message', async () => {
            const request = await assemble({
                settings: makeSummarySettings({
                    layer0RecallPreset: 'custom',
                    layer0RecallBody: 'custom recall sentinel\n1. answer this first.',
                }),
            });

            expect(request.recall).toContain('custom recall sentinel');
            expect(request.recall).toContain('1. answer this first.');
        });

        it('keeps the promotion payload and renders the repair reason in the recall limits', async () => {
            const request = await assemble({
                settings: makeSummarySettings({
                    promotionUserPrompt: 'custom {{story_txt}} payload',
                }),
                metadata: {
                    kind: 'promotion',
                    layerIndex: 1,
                    promotionRepair: {
                        reason: 'too-long',
                        outputTokens: 900,
                        hardMaxTokens: 300,
                        targetTokens: 200,
                        rejectedSummary: 'One long sentence about the scene replay.',
                    },
                },
            });

            expect(request.recall).toContain('limits:');
            expect(request.prompt).toContain('custom PASSAGE BODY payload');
            expect(request.recall).toMatch(/repair:/);
            const limitsIndex = request.recall.indexOf('limits:');
            expect(request.recall.indexOf('repair:')).toBeGreaterThan(limitsIndex);
        });
    });
});

describe('request-messages-adapters', () => {
    const SYSTEM = 'system message';
    const PAYLOAD = 'payload message';
    const RECALL = 'recall message\nNow write the <narrative> envelope.';

    /** The host generateRaw options the default adapter built. */
    function capturedGenerateRawOptions(context) {
        expect(context.generateRaw).toHaveBeenCalledOnce();
        return context.generateRaw.mock.calls[0][0];
    }

    /** The messages a profile sendRequest handed the host service. */
    function capturedProfileMessages(sendRequest) {
        expect(sendRequest).toHaveBeenCalledOnce();
        const [profileId, messages, tokenLimit, options] = sendRequest.mock.calls[0];
        return { profileId, messages, tokenLimit, options };
    }

    describe('default connection adapter', () => {
        it('sends the system message and both user messages, in order', async () => {
            const generateRaw = vi.fn().mockResolvedValue('summary');
            installSummaryContext({ generateRaw });

            const result = await sendViaDefault(SYSTEM, PAYLOAD, 0, RECALL);

            const options = capturedGenerateRawOptions({ generateRaw });
            expect(result).toBe('summary');
            expect(options.systemPrompt).toBe(SYSTEM);
            expect(options.prompt).toEqual([
                { role: 'user', content: PAYLOAD },
                { role: 'user', content: RECALL },
            ]);
        });

        it('keeps two user messages when the family carries no recall block', async () => {
            const generateRaw = vi.fn().mockResolvedValue('summary');
            installSummaryContext({ generateRaw });

            await sendViaDefault(SYSTEM, PAYLOAD, 0);

            expect(capturedGenerateRawOptions({ generateRaw }).prompt).toEqual([
                { role: 'user', content: PAYLOAD },
            ]);
        });
    });

    describe('profile connection adapter', () => {
        it('sends the system message and both user messages, with the preset off', async () => {
            installSummaryContext();
            const sendRequest = vi.fn().mockResolvedValue('summary');
            installSummaryContext({ ConnectionManagerRequestService: { sendRequest } });

            const result = await sendViaProfile({
                profileId: 'profile-1',
                systemPrompt: SYSTEM,
                userPrompt: PAYLOAD,
                recall: RECALL,
            });

            const { profileId, messages, options } = capturedProfileMessages(sendRequest);
            expect(result).toBe('summary');
            expect(profileId).toBe('profile-1');
            expect(messages).toEqual([
                { role: 'system', content: SYSTEM },
                { role: 'user', content: PAYLOAD },
                { role: 'user', content: RECALL },
            ]);
            expect(options.includePreset).toBe(false);
            expect(options.includeInstruct).toBe(false);
        });
    });

    describe('attempt transaction log', () => {
        it('logs the system message and both user messages of the request', () => {
            const context = installSummaryContext();
            context.extensionSettings[MODULE_NAME].promptInputLogMode = true;

            const logged = [];
            const log = vi.spyOn(console, 'log').mockImplementation((line) => logged.push(line));
            const group = vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
            const groupEnd = vi.spyOn(console, 'groupEnd').mockImplementation(() => {});

            logLlmAttemptTransaction({
                label: 'Layer 0',
                routeLabel: 'primary',
                attempt: 0,
                status: 'completed',
                durationMs: 10,
                systemPrompt: SYSTEM,
                prompt: PAYLOAD,
                recall: RECALL,
                cleanedResult: 'summary',
                error: null,
            });

            const input = JSON.parse(logged[0]);
            expect(input.messages).toEqual([
                { role: 'system', content: SYSTEM },
                { role: 'user', content: PAYLOAD },
                { role: 'user', content: RECALL },
            ]);

            log.mockRestore();
            group.mockRestore();
            groupEnd.mockRestore();
        });
    });
});

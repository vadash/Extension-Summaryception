import { describe, expect, it } from 'vitest';

import { buildSummarizerPipelineInput } from '../src/core/summarizer-pipeline.js';
import { EXECUTION_TRIGGER_L0, EXECUTION_TRIGGER_PROMO } from '../src/foundation/prompt-parts.js';
import {
    LAYER0_RECALL_TASKS,
    PROMOTION_RECALL_TASKS,
    RECALL_COMPLIANCE,
} from '../src/foundation/prompt-constants.js';
import { installSummaryContext, makeSummarySettings } from './test-helpers.js';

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

    it('numbers one recall task line per family task, in the settled order', async () => {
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
        expect(layer0Lines).toHaveLength(5);
        expect(promotionLines).toHaveLength(5);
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

    it('renders the promotion repair reason in the recall limits', async () => {
        const request = await assemble({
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
        expect(request.recall).toMatch(/repair:/);
        const limitsIndex = request.recall.indexOf('limits:');
        expect(request.recall.indexOf('repair:')).toBeGreaterThan(limitsIndex);
    });
});

describe('auditor request messages', () => {
    it('substitutes prior state and turns without recall or repair messages', async () => {
        const request = await assemble({ metadata: { kind: 'auditor' } });
        expect(request.prompt).toContain('PASSAGE BODY');
        expect(request.prompt).toContain('PRIOR BODY');
        expect(request.recall).toBe('');
        expect(request.repairRecall).toBe('');
        expect(request.repairPrompt).toBe('');
    });
});

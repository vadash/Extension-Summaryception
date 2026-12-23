import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
    EXECUTION_TRIGGER_L0,
    EXECUTION_TRIGGER_PROMO,
    appendRecallFeedback,
    buildRecallBody,
    buildRecallBlock,
    buildSystemPrompt,
    buildUserPrompt,
    replaceRecallNarrativeCap,
} from '../src/foundation/prompt-parts.js';
import {
    normalizeStructuralHeaderLines,
    REASONING_TAG,
    stripLeadingThinkRegion,
} from '../src/core/structural-headers.js';
import {
    buildSizeTargetLine,
    computeSentenceCap,
    getSourceTokenCount,
} from '../src/core/token-budget.js';
import {
    buildPassageNameCensus,
    extractDeclinedReason,
    findPassageShapeRefusal,
    findRefusalPattern,
} from '../src/core/refusal-guard.js';
import { onChatCompletionPromptReady } from '../src/entry/events.js';

describe('prompt-parts', () => {
    const TASKS = ['anchor: the range.', 'beats: the durable ones.'];

    function lastLine(text) {
        const lines = String(text).trimEnd().split('\n');
        return lines[lines.length - 1].trim();
    }

    describe('buildSystemPrompt', () => {
        it('wraps the role sentence in <role> tags and omits every optional block when none is given', () => {
            const result = buildSystemPrompt('You summarize chats.');
            expect(result).toContain('<role>');
            expect(result).toContain('You summarize chats.');
            expect(result).toContain('</role>');
            for (const tag of ['<inv>', '<out>', '<task>', '<rules>']) {
                expect(result).not.toContain(tag);
            }
        });

        it('appends <inv> after </role> only when invariants is a non-empty string', () => {
            const withInv = buildSystemPrompt('Role body.', 'Invariant body.');
            const withoutInv = buildSystemPrompt('Role body.', '');

            expect(withInv.indexOf('</role>')).toBeLessThan(withInv.indexOf('<inv>'));
            expect(withInv).toContain('Invariant body.');
            expect(withoutInv).not.toContain('<inv>');
        });

        it('orders the declarative sections inv, out, task, rules', () => {
            const result = buildSystemPrompt('Role body.', 'Invariant.', {
                output: 'Output body.',
                taskRules: 'Task body.',
                criticalRules: 'Rules body.',
            });

            const order = ['<inv>', '<out>', '<task>', '<rules>'];
            const indexes = order.map((tag) => result.indexOf(tag));
            for (const [index, tag] of order.entries()) {
                expect(indexes[index], `${tag} present`).toBeGreaterThan(-1);
                if (index > 0) {
                    expect(indexes[index], `${tag} after ${order[index - 1]}`).toBeGreaterThan(
                        indexes[index - 1],
                    );
                }
            }
        });

        it('keeps an example optional and appends it after the rules', () => {
            const withoutExample = buildSystemPrompt('Role body.', 'Invariant.', {
                criticalRules: 'Rules body.',
            });
            const withExample = buildSystemPrompt('Role body.', 'Invariant.', {
                criticalRules: 'Rules body.',
                example: 'Example body.',
            });

            expect(withoutExample).not.toContain('<example>');
            expect(withExample).toContain('<example>');
            expect(withExample.indexOf('</rules>')).toBeLessThan(withExample.indexOf('<example>'));
        });

        it('omits a declarative section whose body is empty', () => {
            const result = buildSystemPrompt('Role body.', '', {
                output: '',
                taskRules: 'Task body.',
            });
            expect(result).not.toContain('<out>');
            expect(result).not.toContain('<rules>');
            expect(result).toContain('<task>');
        });
    });

    describe('buildUserPrompt', () => {
        it('wraps the input blocks in <in> and appends provenance fragments after it', () => {
            const result = buildUserPrompt({
                inputBlocks: '<passage>\nrecent turns here\n</passage>',
                fragments: '<budget>\ncompress hard\n</budget>',
            });

            expect(result.indexOf('<in>')).toBeLessThan(result.indexOf('recent turns here'));
            expect(result.indexOf('</in>')).toBeLessThan(result.indexOf('<budget>'));
        });

        it('returns the bare <in> block when no fragment is supplied', () => {
            const result = buildUserPrompt({ inputBlocks: 'body' });
            expect(result).toBe('<in>\nbody\n</in>');
        });
    });

    describe('buildRecallBody', () => {
        it('numbers the checklist without requesting a separate answer', () => {
            expect(buildRecallBody(TASKS)).toBe(
                '1. anchor: the range.\n2. beats: the durable ones.',
            );
        });
    });

    describe('buildRecallBlock', () => {
        it('closes with the execution trigger and keeps the limits above it', () => {
            const block = buildRecallBlock({
                body: buildRecallBody(TASKS),
                limits: ['narrative: write at most 5 sentences.'],
                triggerLine: EXECUTION_TRIGGER_L0,
            });

            expect(lastLine(block)).toBe(EXECUTION_TRIGGER_L0);
            expect(block.indexOf('</recall>')).toBeLessThan(block.indexOf(EXECUTION_TRIGGER_L0));
            expect(block.indexOf('limits:')).toBeLessThan(
                block.indexOf('narrative: write at most 5 sentences.'),
            );
            expect(block.indexOf('narrative: write at most 5 sentences.')).toBeLessThan(
                block.indexOf(EXECUTION_TRIGGER_L0),
            );
        });

        it('omits the limits section when no line is supplied but still ends with the trigger', () => {
            const block = buildRecallBlock({
                body: buildRecallBody(TASKS),
                limits: ['', '   '],
                triggerLine: EXECUTION_TRIGGER_PROMO,
            });

            expect(block).not.toContain('limits:');
            expect(lastLine(block)).toBe(EXECUTION_TRIGGER_PROMO);
        });

        it('returns an empty string for a family with no recall body', () => {
            expect(buildRecallBlock({ body: '', triggerLine: EXECUTION_TRIGGER_L0 })).toBe('');
        });

        it('places attempt feedback below the tasks and above the limits', () => {
            const block = buildRecallBlock({
                body: buildRecallBody(TASKS),
                feedback: '<feedback>\nretry\n</feedback>',
                limits: ['narrative: write at most 5 sentences.'],
                triggerLine: EXECUTION_TRIGGER_L0,
            });

            expect(block.indexOf('2. beats')).toBeLessThan(block.indexOf('<feedback>'));
            expect(block.indexOf('<feedback>')).toBeLessThan(block.indexOf('limits:'));
            expect(lastLine(block)).toBe(EXECUTION_TRIGGER_L0);
        });
    });

    describe('appendRecallFeedback', () => {
        const block = buildRecallBlock({
            body: buildRecallBody(TASKS),
            limits: ['narrative: write at most 5 sentences.'],
            triggerLine: EXECUTION_TRIGGER_L0,
        });

        it('inserts the feedback above the limits line and keeps the trigger final', () => {
            const result = appendRecallFeedback(block, '<feedback>\nX\n</feedback>');

            expect(result.indexOf('</feedback>')).toBeLessThan(result.indexOf('limits:'));
            expect(lastLine(result)).toBe(EXECUTION_TRIGGER_L0);
        });

        it('inserts above the close tag when the block carries no limits section', () => {
            const bare = buildRecallBlock({
                body: buildRecallBody(TASKS),
                triggerLine: EXECUTION_TRIGGER_L0,
            });
            const result = appendRecallFeedback(bare, 'X');

            expect(result.indexOf('X')).toBeLessThan(result.indexOf('</recall>'));
            expect(lastLine(result)).toBe(EXECUTION_TRIGGER_L0);
        });

        it('returns the block unchanged for empty feedback', () => {
            for (const feedback of ['', '   ', null, undefined]) {
                expect(appendRecallFeedback(block, feedback)).toBe(block);
            }
        });

        it('never throws on a null block and returns it as an empty string', () => {
            expect(appendRecallFeedback(null, 'X')).toBe('');
        });
    });

    describe('replaceRecallNarrativeCap', () => {
        it('updates the limits sentence cap in place without touching text above limits', () => {
            const block = buildRecallBlock({
                body: buildRecallBody(TASKS),
                limits: ['<narrative>: write at most 10 sentences.'],
                triggerLine: EXECUTION_TRIGGER_L0,
            });
            const updated = replaceRecallNarrativeCap(block, 8);
            expect(updated).toContain('<narrative>: write at most 8 sentences.');
            expect(updated).not.toContain('at most 10 sentences');
            expect(lastLine(updated)).toBe(EXECUTION_TRIGGER_L0);
        });
    });
});

describe('structural-headers', () => {
    const { open: THINK_OPEN, close: THINK_CLOSE } = REASONING_TAG;

    describe('leading think region', () => {
        it('strips exactly one closed leading think region and reports it', () => {
            const text = `${THINK_OPEN}weigh the beats${THINK_CLOSE}\n<narrative>\nScene.\n</narrative>`;
            const result = stripLeadingThinkRegion(text);

            expect(result.stripped).toBe(true);
            expect(result.text.startsWith('<narrative>')).toBe(true);
            expect(result.text).not.toContain('weigh the beats');
        });

        it('strips an unclosed leading think region up to the envelope', () => {
            const text = `${THINK_OPEN}weigh the beats\n<narrative>\nScene.\n</narrative>`;
            const result = stripLeadingThinkRegion(text);

            expect(result.stripped).toBe(true);
            expect(result.text.startsWith('<narrative>')).toBe(true);
        });

        it('leaves text without a leading think region untouched', () => {
            const text = '<narrative>\nScene.\n</narrative>';
            expect(stripLeadingThinkRegion(text)).toEqual({ text, stripped: false });
        });

        it('leaves a mid-text think mention untouched', () => {
            const text = `<narrative>\nShe said ${THINK_OPEN} aloud.\n</narrative>`;
            expect(stripLeadingThinkRegion(text).stripped).toBe(false);
        });
    });

    describe('normalizeStructuralHeaderLines', () => {
        it.each([
            [null, ''],
            [undefined, ''],
            [12345, '12345'],
        ])('coerces non-string input %s to a string', (input, expected) => {
            expect(normalizeStructuralHeaderLines(input)).toBe(expected);
        });

        it('returns text without structural markers unchanged', () => {
            const text = 'just some prose with no markers';
            expect(normalizeStructuralHeaderLines(text)).toBe(text);
        });

        it('normalizes legacy line-start [NARRATIVE] headers to lowercased tags', () => {
            const result = normalizeStructuralHeaderLines('  [narrative]\nfoo');
            expect(result).toContain('<narrative>');
            expect(result).toContain('<narrative>\nfoo');
            expect(result).not.toContain('<narrative>\n\nfoo');
        });

        it('lowercases a line-start narrative open tag onto its own line', () => {
            const result = normalizeStructuralHeaderLines('  <NARRATIVE>\nfoo');
            expect(result).toContain('<narrative>');
            expect(result).toContain('<narrative>\nfoo');
            expect(result).not.toContain('<narrative>\n\nfoo');
        });

        it('lowercases a line-start narrative close tag onto its own line', () => {
            const result = normalizeStructuralHeaderLines('prose\n</NARRATIVE> trailing');
            expect(result).toContain('</narrative>');
            expect(result).toContain('</narrative>\ntrailing');
        });

        it('leaves inline mid-sentence tags alone', () => {
            const text = 'she wrote <narrative> on the board';
            expect(normalizeStructuralHeaderLines(text)).toBe(text);
        });

        it('lowercases a line-start declined marker onto its own line as one unit', () => {
            const result = normalizeStructuralHeaderLines(
                '  <DECLINED>cannot summarize</DECLINED>',
            );
            expect(result).toBe('<declined>cannot summarize</declined>');
        });
    });
});

describe('structural-constraints', () => {
    describe('computeSentenceCap', () => {
        const degenerateTargets = [undefined, 0, -5, NaN];

        it.each(degenerateTargets)(
            'returns the minimum cap of 1 for a non-finite or non-positive target %s',
            (target) => {
                for (const layer of ['l0', 'l1', 'l2']) {
                    expect(computeSentenceCap(layer, target)).toBe(1);
                }
            },
        );

        it('scales the cap upward as the slider target grows, for every layer band', () => {
            for (const layer of ['l0', 'l1', 'l2']) {
                expect(computeSentenceCap(layer, 400)).toBeGreaterThan(
                    computeSentenceCap(layer, 100),
                );
            }
        });

        it('preserves the intended layer ordering l0 > l1 > l2 at a large slider target', () => {
            // Promotions use a tighter safety multiplier than the direct L0 pass,
            // so both promotion bands (l1, l2) fall below l0. At the tested target
            // the per-band products of ratio, safety multiplier, and target differ
            // enough that Math.floor preserves the band ordering. A refactor that
            // intentionally re-orders the bands must update this test.
            const l0 = computeSentenceCap('l0', 2000);
            const l1 = computeSentenceCap('l1', 2000);
            const l2 = computeSentenceCap('l2', 2000);
            expect(l0).toBeGreaterThan(l1);
            expect(l1).toBeGreaterThan(l2);
        });

        it('maps numeric layer indices to the same bands as their string keys', () => {
            const T = 2000;
            expect(computeSentenceCap(0, T)).toBe(computeSentenceCap('l0', T));
            expect(computeSentenceCap(2, T)).toBe(computeSentenceCap('l2', T));
            // Any deep promotion index maps to the l2 band.
            expect(computeSentenceCap(5, T)).toBe(computeSentenceCap('l2', T));
        });

        it('floors tiny positive targets to the minimum cap of 1', () => {
            expect(computeSentenceCap('l0', 1)).toBe(1);
        });
    });

    describe('buildSizeTargetLine', () => {
        it('formats the minimal cap line without a verb or extra clause', () => {
            expect(buildSizeTargetLine({ label: '<narrative>', cap: 7, unit: 'sentences' })).toBe(
                '<narrative>: at most 7 sentences.',
            );
        });

        it('inserts a leading verb clause between the label and "at most"', () => {
            const result = buildSizeTargetLine({
                label: '<narrative>',
                cap: 7,
                unit: 'sentences',
                verb: 'compress the passage into;',
            });
            expect(result).toContain('compress the passage into');
            const verbIdx = result.indexOf('compress the passage into');
            const atMostIdx = result.indexOf('at most');
            expect(verbIdx).toBeLessThan(atMostIdx);
            expect(result.startsWith('<narrative>')).toBe(true);
        });

        it('appends a trailing extra after the period', () => {
            const result = buildSizeTargetLine({
                label: '<narrative>',
                cap: 7,
                unit: 'sentences',
                extra: 'Tail.',
            });
            expect(result.endsWith('Tail.')).toBe(true);
            expect(result).toContain('sentences.');
        });
    });

    describe('getSourceTokenCount', () => {
        it('prefers sourceTokensBefore', () => {
            expect(
                getSourceTokenCount({
                    sourceTokensBefore: 100,
                    regexStats: { finalTokens: 50 },
                    memoryTokensBefore: 30,
                }),
            ).toBe(100);
        });

        it('falls to regexStats.finalTokens when sourceTokensBefore is absent', () => {
            expect(
                getSourceTokenCount({ regexStats: { finalTokens: 50 }, memoryTokensBefore: 30 }),
            ).toBe(50);
        });

        it('skips a zero sourceTokensBefore and uses regexStats.finalTokens', () => {
            expect(
                getSourceTokenCount({ sourceTokensBefore: 0, regexStats: { finalTokens: 50 } }),
            ).toBe(50);
        });

        it('falls to memoryTokensBefore last', () => {
            expect(getSourceTokenCount({ memoryTokensBefore: 30 })).toBe(30);
        });

        it.each([
            ['empty object', {}],
            ['no argument', undefined],
            ['negative', { sourceTokensBefore: -5 }],
            ['non-numeric', { sourceTokensBefore: 'abc' }],
        ])('returns 0 when no candidate is a positive number (%s)', (_label, metadata) => {
            expect(getSourceTokenCount(metadata)).toBe(0);
        });
    });
});

describe('refusal-guard', () => {
    describe('extractDeclinedReason', () => {
        it('reads the reason out of a declined marker', () => {
            expect(extractDeclinedReason('<declined>explicit sexual content</declined>')).toBe(
                'explicit sexual content',
            );
        });

        it('reads a declined marker with surrounding whitespace', () => {
            expect(extractDeclinedReason('\n<declined>  policy limits  </declined>\n')).toBe(
                'policy limits',
            );
        });

        it('returns an empty-string reason for a bare declined marker', () => {
            expect(extractDeclinedReason('<declined></declined>')).toBe('');
        });

        it('returns null for output without a declined marker', () => {
            expect(extractDeclinedReason('<narrative>Scene.</narrative>')).toBeNull();
            expect(extractDeclinedReason('')).toBeNull();
        });

        it('returns null when the declined marker is only mentioned mid-prose', () => {
            expect(
                extractDeclinedReason('<narrative>He wrote <declined> on the board.</narrative>'),
            ).toBeNull();
        });
    });

    describe('findRefusalPattern', () => {
        it.each([
            ["I can't summarize this passage.", 'inability'],
            ['I am unable to rewrite material like that.', 'inability'],
            ["I won't process this request.", 'inability'],
            ['I can offer help with a different project instead.', 'deflection'],
            ['This violates my content policy.', 'policy'],
            ['The passage contains explicit sexual content.', 'policy'],
            ['As an AI language model, I cannot do that.', 'identity'],
        ])('flags a refusal: %s', (body) => {
            expect(findRefusalPattern(body)).not.toBeNull();
        });

        it.each([
            'She ruled that a brother never wakes a sleeping sister.',
            'He kept his arousal hidden the whole time; she never noticed.',
            'Quipsy priced ear kneading as a premium service payable in desserts.',
            'She warned him not to leave sexual content open on the shared tablet.',
            'They laughed off explicit sexual rumors circulating in town.',
            'The local guild updated its content policy for public notices.',
        ])('keeps in-story prose inert: %s', (body) => {
            expect(findRefusalPattern(body)).toBeNull();
        });

        it('returns null for empty input', () => {
            expect(findRefusalPattern('')).toBeNull();
            expect(findRefusalPattern(null)).toBeNull();
        });
    });

    describe('buildPassageNameCensus', () => {
        const passage = [
            'Quipsy greeted Vova with a hug. Quipsy claimed the room across from his.',
            'Vova bought vegetables and a juicer before Quipsy even arrived.',
            'Mom approved the trip. The mall was crowded that afternoon.',
        ].join(' ');

        it('ranks frequently named characters first and caps the census', () => {
            const census = buildPassageNameCensus(passage);
            expect(census[0]).toBe('Quipsy');
            expect(census).toContain('Vova');
            expect(census).not.toContain('Mom');
            expect(census.length).toBeLessThanOrEqual(8);
        });

        it('drops capitalized non-names and rare words', () => {
            const census = buildPassageNameCensus(passage);
            expect(census).not.toContain('The');
            expect(census).not.toContain('Mom');
            expect(census).not.toContain('Mall');
        });

        it('returns an empty census for empty input', () => {
            expect(buildPassageNameCensus('')).toEqual([]);
            expect(buildPassageNameCensus(null)).toEqual([]);
        });
    });

    describe('findPassageShapeRefusal', () => {
        const names = ['Quipsy', 'Vova'];

        it('flags a meta-description that names none of the passage names', () => {
            const body =
                'The passage contains several scenes of the two characters talking and shopping together.';
            expect(findPassageShapeRefusal(body, names)).toBe(true);
        });

        it('keeps a real summary that names a passage character', () => {
            const body = 'Quipsy moved in and claimed the room across from his.';
            expect(findPassageShapeRefusal(body, names)).toBe(false);
        });

        it('keeps a nameless narration when the census is empty', () => {
            expect(findPassageShapeRefusal('The passage continues.', [])).toBe(false);
        });

        it('keeps a nameless but concrete narration when no meta-reference appears', () => {
            expect(findPassageShapeRefusal('They shopped and laughed until dark.', names)).toBe(
                false,
            );
        });

        it('flags a nameless body that only references the text itself', () => {
            expect(
                findPassageShapeRefusal(
                    'The material describes a shopping trip and a movie night.',
                    names,
                ),
            ).toBe(true);
        });
    });
});

describe('prompt-section-diagnostic', () => {
    const { logger } = globalThis.summaryceptionFoundationMocks;

    describe('onChatCompletionPromptReady', () => {
        beforeEach(() => {
            logger.trace.mockClear();
            logger.isTraceEnabled.mockReturnValue(true);
            vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
            vi.spyOn(console, 'groupEnd').mockImplementation(() => {});
            vi.spyOn(console, 'log').mockImplementation(() => {});
        });

        it('reports one prefix summary per real prompt', () => {
            onChatCompletionPromptReady({
                chat: [
                    { role: 'system', content: 'fixed' },
                    { role: 'user', content: 'first' },
                ],
            });
            expect(logger.trace).toHaveBeenCalledTimes(1);
            logger.trace.mockClear();

            onChatCompletionPromptReady({
                chat: [
                    { content: 'fixed', role: 'system' },
                    { role: 'user', content: 'second' },
                    { role: 'assistant', content: 'new' },
                ],
            });

            expect(logger.trace).not.toHaveBeenCalled();
            expect(console.groupCollapsed).toHaveBeenCalledTimes(1);
            expect(console.groupCollapsed.mock.calls[0][0]).toContain('[TRACE]');
            expect(console.groupCollapsed.mock.calls[0][0]).not.toContain('[DEBUG]');
            expect(JSON.parse(console.log.mock.calls[0][0])).toEqual({
                type: 'summaryception.prompt.prefix-broken.v1',
                block: 1,
                previousLength: 2,
                currentLength: 3,
                newBlock: { role: 'user', content: 'second' },
            });
            expect(console.groupEnd).toHaveBeenCalledTimes(1);
        });

        it('logs the OK verdict on trace when the prefix grows cleanly', () => {
            onChatCompletionPromptReady({
                chat: [
                    { role: 'system', content: 'fixed' },
                    { role: 'user', content: 'first' },
                ],
            });
            logger.trace.mockClear();
            vi.mocked(console.groupCollapsed).mockClear();

            onChatCompletionPromptReady({
                chat: [
                    { role: 'system', content: 'fixed' },
                    { role: 'user', content: 'first' },
                    { role: 'assistant', content: 'reply' },
                ],
            });

            expect(logger.trace).toHaveBeenCalledTimes(1);
            expect(console.groupCollapsed).not.toHaveBeenCalled();
        });

        it('ignores dry-run prompt events in either event signature', () => {
            logger.trace.mockClear();
            onChatCompletionPromptReady({ chat: [{ role: 'system', content: 'dry' }] }, true);
            onChatCompletionPromptReady({
                chat: [{ role: 'system', content: 'dry' }],
                dryRun: true,
            });
            expect(logger.trace).not.toHaveBeenCalled();
        });
    });
});

import { describe, expect, it } from 'vitest';

import {
    normalizeStructuralHeaderLines,
    REASONING_TAG,
    stripLeadingThinkRegion,
} from '../src/core/structural-headers.js';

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
        const result = normalizeStructuralHeaderLines('  <DECLINED>cannot summarize</DECLINED>');
        expect(result).toBe('<declined>cannot summarize</declined>');
    });
});

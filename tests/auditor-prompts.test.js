import { describe, expect, it } from 'vitest';

import { defaultSettings } from '../src/foundation/constants.js';
import { getSettings } from '../src/foundation/settings.js';
import { installSummaryContext } from './test-helpers.js';

describe('auditor prompt profiles', () => {
    it('normalizes invalid auditor presets back to the registered defaults', () => {
        installSummaryContext({
            settings: {
                auditorSystemPromptPreset: 'bogus',
                auditorSystemPrompt: 'drifted text',
                auditorPromptPreset: 'also-bogus',
                auditorUserPrompt: 'drifted text',
            },
        });

        const s = getSettings();
        expect(s.auditorSystemPromptPreset).toBe('continuity');
        expect(s.auditorSystemPrompt).toBe(defaultSettings.auditorSystemPrompt);
        expect(s.auditorPromptPreset).toBe('continuity');
        expect(s.auditorUserPrompt).toBe(defaultSettings.auditorUserPrompt);
    });

    it('keeps saved continuity selections and custom auditor text through normalization', () => {
        installSummaryContext({
            settings: {
                auditorSystemPromptPreset: 'continuity',
                auditorSystemPrompt: defaultSettings.auditorSystemPrompt,
                auditorPromptPreset: 'custom',
                auditorUserPrompt: 'my auditor prompt',
            },
        });

        const s = getSettings();
        expect(s.auditorSystemPromptPreset).toBe('continuity');
        expect(s.auditorPromptPreset).toBe('custom');
        expect(s.auditorUserPrompt).toBe('my auditor prompt');
    });
});

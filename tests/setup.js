import { afterEach, beforeEach, vi } from 'vitest';

import { installSummaryContext } from './test-context.js';
import { initChatPersistence } from '../src/core/persist-state.js';

const foundationMocks = vi.hoisted(() => ({ context: {}, logger: {}, originals: [] }));

vi.mock('../src/foundation/context.js', async (importOriginal) => {
    const actual = await importOriginal();
    for (const [name, implementation] of Object.entries(actual)) {
        const mock =
            name === 'registerMacro' ? vi.fn().mockResolvedValue(true) : vi.fn(implementation);
        foundationMocks.context[name] = mock;
        foundationMocks.originals.push([
            mock,
            name === 'registerMacro' ? async () => true : implementation,
        ]);
    }
    return foundationMocks.context;
});

vi.mock('../src/foundation/logger.js', async (importOriginal) => {
    const actual = await importOriginal();
    for (const [name, implementation] of Object.entries(actual)) {
        const mock = vi.fn(implementation);
        foundationMocks.logger[name] = mock;
        foundationMocks.originals.push([mock, implementation]);
    }
    return foundationMocks.logger;
});

globalThis.summaryceptionFoundationMocks = foundationMocks;

beforeEach(() => {
    for (const [mock, implementation] of foundationMocks.originals) {
        mock.mockReset().mockImplementation(implementation);
    }
    installSummaryContext();
    initChatPersistence({
        saveChat: foundationMocks.context.saveChat,
        saveMetadata: foundationMocks.context.saveMetadata,
    });
});

afterEach(() => {
    if ('toastr' in globalThis) {
        delete globalThis.toastr;
    }
    if ('$' in globalThis) {
        delete globalThis.$;
    }
});

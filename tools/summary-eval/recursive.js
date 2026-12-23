import { defaultSettings, MODULE_NAME } from '../../src/foundation/constants.js';
import { generateValidatedPromotion } from '../../src/core/promotion-candidate.js';
import { getChatStore } from '../../src/foundation/chat-store.js';
import {
    buildPromotedSnippetMetadata,
    formatAnchoredSnippetNarrative,
} from '../../src/core/snippet-metadata.js';
import { countTextTokens } from '../../src/core/token-count.js';
import { buildMemoryBody } from '../../src/core/memory-injection.js';
import { readRun, save, local } from './runner.js';
import { join } from 'node:path';
import { hash } from './provider.js';

function asSnippet(record, chat) {
    const { start, end, score } = record;
    return {
        text: score.narrative,
        currentDateTime: score.currentDateTime,
        sourceMessageIds: chat.slice(start, end + 1).map((m) => m.sc_id),
    };
}

// One sequential store per chain. A rejected group cannot silently feed the next layer.
export async function fold(
    session,
    { source, variants, merges, batches, rolling, target, dataset, mode },
) {
    const records = await readRun(source);
    const settings = { ...defaultSettings, layer0SummaryTokenTarget: target };
    const { context } = session;
    for (const variant of variants) {
        const base = batches
            .slice(0, 9)
            .map((b) =>
                records.find(
                    (r) =>
                        r.batch === b.id &&
                        r.variant === variant &&
                        !r.repeat &&
                        r.score.status === 'success' &&
                        r.sourceHash === hash(b.lines) &&
                        r.dataset === dataset &&
                        r.mode === mode,
                ),
            );
        if (base.length !== 9 || base.includes(undefined))
            throw new Error(`Need nine matching, accepted L0 windows in ${source} for ${variant}`);
        for (const id of merges) {
            const name = `${variant}-${id}`;
            context.chatMetadata[MODULE_NAME] = {
                layers: [base.map((r) => asSnippet(r, context.chat)), [], []],
                ghostedMessageIds: [],
                preservedMessages: [],
                mutationEpoch: 0,
            };
            const { layers } = getChatStore();
            let nodes = base;
            for (const level of [1, 2]) {
                const next = [];
                for (let i = 0; i < nodes.length; i += 3) {
                    const children = nodes.slice(i, i + 3);
                    const toMerge = layers[level - 1].slice(0, 3);
                    const lines = children.map((child, j) => ({
                        index: `${child.start}-${child.end}`,
                        text: formatAnchoredSnippetNarrative(toMerge[j]),
                    }));
                    const batch = {
                        id: `L${level}M${i / 3 + 1}`,
                        start: children[0].start,
                        end: children[2].end,
                        lines,
                    };
                    const storyTxt = lines.map((l) => l.text).join('\n\n');
                    const prior = rolling ? buildMemoryBody(layers.slice(level)) : '';
                    const memoryTokensBefore = await countTextTokens(storyTxt);
                    const prepared = {
                        layerIndex: level - 1,
                        mergeCount: 3,
                        settings,
                        toMerge,
                        sourceNarrativeText: storyTxt,
                        memoryTokensBefore,
                        storyTxt,
                        contextStr: prior,
                        promotedMetadata: buildPromotedSnippetMetadata(toMerge),
                        promotionMetadata: {
                            kind: 'promotion',
                            layerIndex: level - 1,
                            mergedSnippetCount: 3,
                            memoryTokensBefore: memoryTokensBefore.count,
                            memoryTokensBeforeEstimated: true,
                        },
                    };
                    let candidate;
                    async function settle(accepted) {
                        if (
                            candidate.score.status === 'success' ||
                            candidate.promotionAccepted !== undefined
                        ) {
                            candidate.promotionAccepted = accepted;
                            candidate.score.status = accepted ? 'success' : 'promotion-rejected';
                            await save(
                                join(
                                    local,
                                    'runs',
                                    candidate.run,
                                    `${name}-${batch.id}-0-${candidate.attempt}.json`,
                                ),
                                candidate,
                            );
                        }
                    }
                    const promoted = await generateValidatedPromotion(prepared, {
                        dispatch: async ({ metadata }) => {
                            if (candidate) await settle(false);
                            candidate = await session.capture({
                                variant: name,
                                id,
                                batch,
                                prior,
                                metadata,
                                level,
                                attempt: metadata.promotionRepair ? 1 : 0,
                            });
                            if (!['success', 'promotion-rejected'].includes(candidate.score.status))
                                return { status: 'failed' };
                            return {
                                status: 'completed',
                                text: `<narrative>${candidate.score.narrative}</narrative>`,
                            };
                        },
                    });
                    await settle(Boolean(promoted));
                    if (!promoted) {
                        console.log('chain stopped', name, batch.id);
                        break;
                    }
                    layers[level - 1].splice(0, 3);
                    layers[level].push(promoted);
                    next.push(candidate);
                }
                if (next.length !== nodes.length / 3) break;
                nodes = next;
            }
        }
    }
}

import { formatMicroficheMarker, formatMicroficheRawMarker } from './microfiche-transport.js';

/**
 * @param {import('./microfiche-policy.js').MicrofichePlan | null} plan - Sealed memory plan.
 * @param {boolean} [includePreserved] - Keep literal barriers only in the first recall copy.
 * @returns {string | null} Marker body, or null without a memory plan.
 */
export function formatMicroficheMemory(plan, includePreserved = true) {
    if (!plan) {
        return null;
    }
    let pageIndex = 0;
    return plan.segments
        .filter((segment) => includePreserved || segment.kind !== 'text' || !segment.preserved)
        .map((segment) =>
            segment.kind === 'image' ? formatMicroficheMarker(pageIndex++) : segment.text,
        )
        .join('\n');
}

/**
 * @param {import('./microfiche-policy.js').MicroficheRawPlan | null} plan - Sealed raw plan.
 * @returns {string} Raw image markers; the chat already carries the raw text tail.
 */
export function formatMicroficheRaw(plan) {
    return (
        plan?.imageTexts.map((_text, index) => formatMicroficheRawMarker(index)).join('\n') ?? ''
    );
}

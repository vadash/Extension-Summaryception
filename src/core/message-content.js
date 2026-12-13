/**
 * @param {{ content?: unknown }} message
 * @param {(text: string) => string} transform
 * @param {boolean} [textPartsOnly] - Guard codecs leave non-text parts untouched.
 * @returns {void}
 */
export function transformMessageContent(message, transform, textPartsOnly = true) {
    const content = message.content;
    if (typeof content === 'string') {
        message.content = transform(content);
    } else if (Array.isArray(content)) {
        for (const part of content) {
            if (
                part &&
                typeof part === 'object' &&
                (!textPartsOnly || part.type === 'text') &&
                typeof part.text === 'string'
            ) {
                part.text = transform(part.text);
            }
        }
    }
}

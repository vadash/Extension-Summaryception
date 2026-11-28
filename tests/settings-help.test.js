import { afterEach, describe, expect, it } from 'vitest';

import { initSettingsHelp } from '../src/entry/settings-help.js';

function makeNode(tagName, { id = '', classes = [], attrs = {}, text = '' } = {}) {
    return {
        tagName,
        id,
        classes: new Set(classes),
        attrs: { ...attrs, ...(id ? { id } : {}) },
        text,
        children: [],
        parent: null,
        removed: false,
    };
}

function matches(node, selector) {
    if (!node || node.removed) {
        return false;
    }
    return String(selector)
        .split(',')
        .some((part) => {
            const candidate = part.trim();
            const labelFor = /^label\[for="(.+)"\]$/.exec(candidate);
            if (labelFor) {
                return node.tagName === 'LABEL' && node.attrs.for === labelFor[1];
            }
            if (candidate === '[aria-live]') {
                return Object.hasOwn(node.attrs, 'aria-live');
            }
            if (candidate === `#${node.id}`) {
                return Boolean(node.id);
            }
            if (candidate === `label[for]`) {
                return node.tagName === 'LABEL' && Boolean(node.attrs.for);
            }
            if (candidate === 'small') {
                return node.tagName === 'SMALL';
            }
            if (candidate.startsWith('.')) {
                return node.classes.has(candidate.slice(1));
            }
            return node.tagName === candidate.toUpperCase();
        });
}

function descendants(nodes, selector) {
    return nodes.flatMap((node) => {
        if (!node || node.removed) {
            return [];
        }
        return [
            ...(matches(node, selector) ? [node] : []),
            ...descendants(node.children, selector),
        ];
    });
}

function installHelpDom(status) {
    const settings = makeNode('DIV', { classes: ['sc-settings'] });
    const body = makeNode('BODY');
    const row = makeNode('LABEL', {
        id: 'sc_guard_mask',
        classes: ['sc-toggle-row'],
        attrs: { for: 'sc_guard_mask' },
    });
    const copy = makeNode('SPAN', { classes: ['sc-toggle-copy'] });
    const title = makeNode('SPAN', { classes: ['sc-toggle-title'], text: 'Braille Guard Mask' });
    const hint = makeNode('SMALL', { classes: ['sc-hint'], text: 'Old hint' });
    copy.children = [title, hint, status];
    row.children = [copy];
    settings.children = [row];
    for (const child of copy.children) {
        child.parent = copy;
    }
    copy.parent = row;
    row.parent = settings;

    function collection(nodes = []) {
        const api = {
            __testCollection: true,
            nodes,
            length: nodes.length,
            0: nodes[0],
            first() {
                return collection(nodes.slice(0, 1));
            },
            find(selector) {
                return collection(descendants(nodes, selector));
            },
            children(selector) {
                return collection(
                    nodes.flatMap((node) =>
                        node.children.filter((child) => matches(child, selector)),
                    ),
                );
            },
            closest(selector) {
                return collection(
                    nodes
                        .map((node) => {
                            let current = node;
                            while (current && !matches(current, selector)) {
                                current = current.parent;
                            }
                            return current;
                        })
                        .filter(Boolean),
                );
            },
            is(selector) {
                return nodes.some((node) => matches(node, selector));
            },
            not(other) {
                const excluded =
                    typeof other === 'string'
                        ? nodes.filter((node) => matches(node, other))
                        : other.nodes;
                return collection(nodes.filter((node) => !excluded.includes(node)));
            },
            addClass() {
                return api;
            },
            attr(name, value) {
                if (arguments.length === 1) {
                    return nodes[0]?.attrs[name];
                }
                for (const node of nodes) {
                    node.attrs[name] = value;
                }
                return api;
            },
            text(value) {
                if (arguments.length === 0) {
                    return nodes[0]?.text;
                }
                for (const node of nodes) {
                    node.text = value;
                }
                return api;
            },
            append(child) {
                for (const node of child.nodes) {
                    node.parent = nodes[0];
                    nodes[0]?.children.push(node);
                }
                return api;
            },
            appendTo(parent) {
                if (typeof parent === 'string') {
                    globalThis.$(parent).append(api);
                } else {
                    parent.append(api);
                }
                return api;
            },
            insertAfter() {
                return api;
            },
            remove() {
                for (const node of nodes) {
                    node.removed = true;
                    if (node.parent) {
                        node.parent.children = node.parent.children.filter(
                            (child) => child !== node,
                        );
                    }
                }
                return api;
            },
            each(callback) {
                nodes.forEach((node, index) => callback.call(node, index, node));
                return api;
            },
        };
        let proxy;
        proxy = new Proxy(api, {
            get(target, property) {
                const value = property in target ? target[property] : () => target;
                if (typeof value !== 'function') {
                    return value;
                }
                return (...args) => {
                    const result = Reflect.apply(value, target, args);
                    return result === target ? proxy : result;
                };
            },
        });
        return proxy;
    }

    globalThis.document = {};
    globalThis.window = {};
    globalThis.$ = (target) => {
        if (target === globalThis.document || target === globalThis.window || target === 'body') {
            return collection([body]);
        }
        if (target?.__testCollection) {
            return target;
        }
        if (typeof target === 'string') {
            if (target.startsWith('<')) {
                const tagName = /^<([a-z0-9]+)/i.exec(target)?.[1]?.toUpperCase() || 'DIV';
                const classMatch = /class=(["'])(.*?)\1/i.exec(target);
                return collection([
                    makeNode(tagName, { classes: classMatch?.[2].split(/\s+/) || [] }),
                ]);
            }
            if (target === '.sc-settings') {
                return collection([settings]);
            }
            return collection([]);
        }
        return collection(target ? [target] : []);
    };
}

describe('settings help dynamic Guard Mask status', () => {
    afterEach(() => {
        delete globalThis.$;
        delete globalThis.document;
        delete globalThis.window;
    });

    it('keeps the live model status when help initializes the Guard row', () => {
        const status = makeNode('SMALL', {
            id: 'sc_guard_mask_model_status',
            classes: ['sc-hint', 'sc-guard-model-status'],
            attrs: { 'aria-live': 'polite' },
            text: 'Supported model: Claude-Sonnet-4',
        });
        installHelpDom(status);

        initSettingsHelp();

        expect(status.removed).toBe(false);
        expect(status.text).toBe('Supported model: Claude-Sonnet-4');
    });
});

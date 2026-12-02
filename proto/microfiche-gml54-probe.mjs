// ============================================================================
// PROTOTYPE — THROWAWAY. Do not ship to main. Do not import from src/.
// Question: how does GML 5.4 (via local Anthropic proxy) handle microfiche
//   images — per-image token bill, image capacity, recall ratio, best format?
// Branch assumption: skill says backend module -> LOGIC branch (shareable HTML
//   demo). Adapted: HTML cannot hold an API key, cannot beat proxy CORS, and
//   cannot render faithful pixels without the real pipeline. A Node probe that
//   reuses the real paginate+render path answers the question; an HTML click
//   demo would test a mock instead of the model. State surfaces on stdout.
// Run: node proto/microfiche-gml54-probe.mjs --images 1 --format anthropic
//      node proto/microfiche-gml54-probe.mjs --images 4 --format anthropic
//      node proto/microfiche-gml54-probe.mjs --images 1 --format openai  (tests
//        whether the proxy tolerates our current default image_url payload)
//      node proto/microfiche-gml54-probe.mjs --images 1 --text  (text control:
//        same words as text; baseline bill + 100%-recall reference)
//      Add --dry to render pages without touching the network.
// Env: ZCODE_API_KEY must be set. Override route with --base --path --model.
// Capture: results stay on stdout; once the verdict lands, commit this file to
//   a throwaway branch (NOT main) and point the issue at it, then delete here.
// ============================================================================

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { MICROFICHE_FONT_FILES, parseMicroficheFont } from '../src/core/microfiche-fonts.js';
import { installMicroficheFonts } from '../src/core/microfiche-font-cache.js';
import { buildMicrofichePageTexts } from '../src/core/microfiche-paginate.js';
import { drawMicrofichePage } from '../src/core/microfiche-render.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

// Anthropic preset values (src/foundation/constants.js): the geometry GML 5.4
// reads as a Claude-family shape. Capacity: floor(1568/11)=142 cols x
// floor(1568/16)=98 rows = 13916 cells/page.
const SHAPE = Object.freeze({
    font: '8x13',
    cellWidth: 11,
    cellHeight: 16,
    stretch: false,
    variant: 'bw',
    stopwordDim: false,
    columns: 1,
    lineRepeat: 1,
    frameSize: 1568,
});

// --- deterministic corpus: numbered needles + filler -------------------------
const WORDS = (
    'harbor ledger anchor brass compass dock elm fig grove hemp iron jute kelp lantern ' +
    'mast north oak pier quartz rudder sail tar umber vane wax yard zinc amber birch cedar'
).split(' ');
const FILL =
    'the night manifest records sealed crates stacked on the stone pier awaiting the tide'.split(
        ' ',
    );

function lcg(seed) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 0x100000000;
    };
}

// One page of prose carrying `needlesPerPage` planted facts. Needles end with
// '.', so pagination breaks on natural boundaries like production text.
// MRCR mode (--mrcr, pairs with --needles 1): the first half of the input texts
// plant originals from one tight keyword field, the second half revise them, and
// every needle trails decoy NOTE lines reusing other field words, so only the
// NEEDLE id disambiguates. Revision needles carry `revises`; main rewrites the
// original's expected word to the revision.
const MRCR_ORIG = ['harbor', 'ledger', 'anchor', 'brass'];
const MRCR_REV = ['compass', 'dock', 'elm', 'fig'];
function makePageText(pageIndex, needlesPerPage, targetChars = 10000, mrcr = null) {
    const lines = [];
    const needles = [];
    const rand = lcg(1000 + pageIndex);
    if (mrcr && needlesPerPage === 1) {
        const half = Math.floor(mrcr.images / 2);
        const slot = pageIndex % Math.max(1, half);
        if (pageIndex < half) {
            const id = `NEEDLE-${String(slot + 1).padStart(3, '0')}`;
            const word = MRCR_ORIG[slot % MRCR_ORIG.length];
            lines.push(`${id} :: the manifest keyword is ${word}.`);
            needles.push({ id, word });
        } else {
            const origSlot = slot % MRCR_ORIG.length;
            const origId = `NEEDLE-${String(origSlot + 1).padStart(3, '0')}`;
            const id = `NEEDLE-${String(half + slot + 1).padStart(3, '0')}`;
            const word = MRCR_REV[slot % MRCR_REV.length];
            lines.push(`${id} :: revision of ${origId}: the manifest keyword is now ${word}.`);
            needles.push({ id, word, revises: origId });
        }
        for (let d = 0; d < 2; d += 1) {
            const decoy = MRCR_ORIG[Math.floor(rand() * MRCR_ORIG.length)];
            lines.push(
                `NOTE-${String(pageIndex * 2 + d + 1).padStart(3, '0')} :: the manifest mentions ${decoy}.`,
            );
        }
    } else {
        for (let k = 0; k < needlesPerPage; k += 1) {
            const id = `NEEDLE-${String(pageIndex * needlesPerPage + k + 1).padStart(3, '0')}`;
            const word = WORDS[(pageIndex * needlesPerPage + k) % WORDS.length];
            lines.push(
                `${id} :: the keyword is ${word}. Sealed under dock charter ${pageIndex + 1}.`,
            );
            needles.push({ id, word });
        }
    }
    let filler = '';
    while (lines.join('\n').length + filler.length < targetChars) {
        const n = 8 + Math.floor(rand() * 8);
        const words = [];
        for (let i = 0; i < n; i += 1) words.push(FILL[Math.floor(rand() * FILL.length)]);
        filler += `${filler ? ' ' : ''}${words.join(' ')}.`;
        if (filler.length > 400) {
            lines.push(filler);
            filler = '';
        }
    }
    if (filler) lines.push(filler);
    return { text: lines.join('\n'), needles };
}

// --- minimal PNG encoder (no deps): 8-bit truecolor, filter 0 ---------------
const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
    }
    return t;
})();

function crc32(bytes) {
    let c = -1;
    for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgb) {
    const raw = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y += 1) {
        raw[y * (width * 3 + 1)] = 0;
        rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}
// JPEG via throwaway-only dep installed outside the repo (see header). Lazy so
// PNG runs never touch it.
let jpegJs = null;
function encodeJpg(rgb, width, height, quality) {
    if (jpegJs === null) {
        const probeRoot = join(tmpdir(), 'proto-deps', 'node_modules');
        const candidates = [process.env.PROBE_JPEG, probeRoot];
        let lastErr = null;
        for (const root of candidates) {
            if (!root) continue;
            try {
                jpegJs = createRequire(join(root, 'noop.js'))('jpeg-js');
                break;
            } catch (err) {
                lastErr = err;
            }
        }
        if (jpegJs === null) {
            throw new Error(
                `jpeg-js not found (tried ${candidates.filter(Boolean).join(', ')}): ` +
                    'npm install --prefix "$TMPDIR/proto-deps" jpeg-js. ' +
                    `Last: ${lastErr ? lastErr.message : 'n/a'}`,
            );
        }
    }
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
        rgba[j] = rgb[i];
        rgba[j + 1] = rgb[i + 1];
        rgba[j + 2] = rgb[i + 2];
        rgba[j + 3] = 0xff;
    }
    return Buffer.from(jpegJs.encode({ data: rgba, width, height }, quality).data);
}

// --- canvas shim: implements the fillRect/toDataURL surface the real ----
// --- renderer needs, so pixels under test equal production pixels. --------
function parseHexColor(style) {
    const m = /^#([0-9a-f]{6})$/i.exec(String(style).trim());
    if (!m) throw new Error(`PROTOTYPE shim cannot paint ${JSON.stringify(style)}`);
    const v = Number.parseInt(m[1], 16);
    return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

function makeCanvasFactory() {
    return (width, height) => {
        const px = Buffer.alloc(width * height * 3, 0xff);
        let style = '#ffffff';
        const ctx = {
            get fillStyle() {
                return style;
            },
            set fillStyle(v) {
                style = v;
            },
            fillRect(x, y, w, h) {
                const [r, g, b] = parseHexColor(style);
                const x0 = Math.max(0, Math.floor(x));
                const y0 = Math.max(0, Math.floor(y));
                const x1 = Math.min(width, Math.ceil(x + w));
                const y1 = Math.min(height, Math.ceil(y + h));
                for (let yy = y0; yy < y1; yy += 1) {
                    for (let xx = x0; xx < x1; xx += 1) {
                        const o = (yy * width + xx) * 3;
                        px[o] = r;
                        px[o + 1] = g;
                        px[o + 2] = b;
                    }
                }
            },
        };
        const canvas = {
            width,
            height,
            toDataURL() {
                return `data:image/png;base64,${encodePng(width, height, px).toString('base64')}`;
            },
        };
        return { canvas, ctx, px };
    };
}
// --- probe ------------------------------------------------------------------
function loadFonts() {
    const parsed = {};
    for (const [name, file] of Object.entries(MICROFICHE_FONT_FILES)) {
        parsed[name] = parseMicroficheFont(name, readFileSync(join(ROOT, 'fonts', file), 'utf8'));
    }
    installMicroficheFonts(parsed);
}

function arg(name, fallback) {
    const i = process.argv.indexOf(`--${name}`);
    if (i < 0) return fallback;
    const v = process.argv[i + 1];
    return v === undefined || v.startsWith('--') ? true : v;
}

async function main() {
    const images = Math.max(1, Number(arg('images', 1)) || 1);
    const needlesPerPage = Math.max(1, Number(arg('needles', 4)) || 4);
    const format = String(arg('format', 'anthropic'));
    const dry = process.argv.includes('--dry');
    const terse = process.argv.includes('--terse');
    const nothink = process.argv.includes('--nothink');
    const textControl = process.argv.includes('--text');
    const base = String(arg('base', 'http://127.0.0.1:8888/buffered')).replace(/\/$/, '');
    const path = String(arg('path', '/v1/messages'));
    const model = String(arg('model', 'claude-opus'));
    const keyName = String(arg('keyenv', 'ZCODE_API_KEY'));
    const key = process.env[keyName];
    const [cellW, cellH] = String(arg('cell', '11x16')).split('x').map(Number);
    const variantArg = String(arg('variant', 'bw'));
    const shape = {
        ...SHAPE,
        cellWidth: Number.isFinite(cellW) && cellW > 0 ? cellW : SHAPE.cellWidth,
        cellHeight: Number.isFinite(cellH) && cellH > 0 ? cellH : SHAPE.cellHeight,
        variant: variantArg === 'sent' ? 'sent' : 'bw',
    };

    loadFonts();
    const pages = [];
    const expected = [];
    const mrcr = process.argv.includes('--mrcr') ? { images } : null;
    const targetChars = Math.max(1000, Number(arg('chars', 10000)) || 10000);
    for (let p = 0; p < images; p += 1) {
        const { text, needles } = makePageText(p, needlesPerPage, targetChars, mrcr);
        expected.push(...needles);
        pages.push(text);
    }
    if (mrcr) {
        // Revisions supersede: the original's expected keyword is the revision's.
        const byId = new Map(expected.map((n) => [n.id, n]));
        for (const n of expected) {
            if (n.revises && byId.has(n.revises)) byId.get(n.revises).word = n.word;
        }
    }
    const { imageTexts } = buildMicrofichePageTexts(pages, shape);

    // Render each page text through the REAL draw path and keep the canvas URL.
    const jpgArg = arg('jpg', null);
    const jpgQuality = jpgArg === null ? null : Math.min(100, Math.max(1, Number(jpgArg) || 80));
    const mime = jpgQuality === null ? 'image/png' : 'image/jpeg';
    const factory = makeCanvasFactory();
    const rendered = imageTexts.map((text) => {
        let made = null;
        const capture = (w, h) => {
            made = factory(w, h);
            return made;
        };
        const drawn = drawMicrofichePage(text, shape, capture);
        const url =
            jpgQuality === null
                ? made.canvas.toDataURL('image/png')
                : `data:image/jpeg;base64,${encodeJpg(made.px, made.canvas.width, made.canvas.height, jpgQuality).toString('base64')}`;
        const byteSize = Buffer.from(url.split(',')[1], 'base64').length;
        return { text, dataUrl: url, pngBytes: byteSize, width: drawn.width, height: drawn.height };
    });

    console.log(
        `cell=${shape.cellWidth}x${shape.cellHeight} variant=${shape.variant} mime=${mime}${jpgQuality === null ? '' : ` q${jpgQuality}`} pages=${rendered.length} expectedNeedles=${expected.length} format=${format} model=${model}`,
    );
    for (const [i, r] of rendered.entries()) {
        console.log(
            `page${i}: ${r.width}x${r.height} pngBytes=${r.pngBytes} ` +
                `dataUrlChars=${r.dataUrl.length} charsOfText=${r.text.length}`,
        );
    }
    if (dry) return;

    const mixed = process.argv.includes('--mixed');
    const shownAs = textControl
        ? 'text'
        : mixed
          ? 'mixed text and microfiche scan images (middle pages as images)'
          : `${rendered.length} microfiche scan image(s)`;
    const recallAsk =
        `You are shown ${shownAs}. ` +
        'List every NEEDLE id with its keyword, one per line as `NEEDLE-001: word`. ' +
        (mrcr ? 'Some needles revise earlier ones; report the FINAL keyword for every id. ' : '') +
        (terse
            ? 'Reply with ONLY those lines, no commentary.'
            : 'Report only what you can read in the images.');
    let content;
    if (textControl) {
        content = [
            ...rendered.map((r) => ({ type: 'text', text: r.text })),
            { type: 'text', text: recallAsk },
        ];
    } else if (mixed) {
        // Lost-in-the-middle test: edge thirds travel as text, middle third as images.
        const third = Math.max(1, Math.floor(rendered.length / 3));
        content = [
            ...rendered.map((r, i) =>
                i >= third && i < rendered.length - third
                    ? {
                          type: 'image',
                          source: {
                              type: 'base64',
                              media_type: mime,
                              data: r.dataUrl.split(',')[1],
                          },
                      }
                    : { type: 'text', text: r.text },
            ),
            { type: 'text', text: recallAsk },
        ];
    } else if (format === 'anthropic') {
        content = [
            ...rendered.map((r) => ({
                type: 'image',
                source: {
                    type: 'base64',
                    media_type: mime,
                    data: r.dataUrl.split(',')[1],
                },
            })),
            { type: 'text', text: recallAsk },
        ];
    } else if (format === 'openai') {
        // Current production default (microfiche-transport.js expandStringContent).
        content = [
            ...rendered.map((r) => ({ type: 'image_url', image_url: { url: r.dataUrl } })),
            { type: 'text', text: recallAsk },
        ];
    } else {
        throw new Error(`unknown --format ${JSON.stringify(format)} (anthropic|openai)`);
    }

    if (!key) throw new Error(`${keyName} is not set`);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120000);
    let res;
    try {
        res = await fetch(`${base}${path}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-api-key': key,
                'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify({
                model,
                max_tokens: 512,
                ...(nothink ? { thinking: { type: 'disabled' } } : {}),
                messages: [{ role: 'user', content }],
            }),
            signal: ctl.signal,
        });
    } finally {
        clearTimeout(timer);
    }
    const bodyText = await res.text();
    if (!res.ok) {
        console.log(
            `HTTP ${res.status} — body follows (route/shape mismatch is itself a finding):`,
        );
        console.log(bodyText.slice(0, 2000));
        process.exitCode = 2;
        return;
    }
    const body = JSON.parse(bodyText);
    const blocks = body.content ?? [];
    console.log(`stop=${body.stop_reason ?? '?'} blocks=[${blocks.map((b) => b.type).join(',')}]`);
    const reply = blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
    const usage = body.usage ?? {};
    const isHit = (n) => reply.includes(n.id) && reply.toLowerCase().includes(n.word.toLowerCase());
    const hits = expected.filter(isHit);
    const missing = expected.filter((n) => !hits.includes(n)).map((n) => `${n.id}:${n.word}`);
    // Depth tag: first rendered page containing the needle id, then quartile.
    const pageOf = (id) => rendered.findIndex((r) => r.text.includes(id));
    const quartiles = [0, 1, 2, 3].map((q) => {
        const inQ = expected.filter((n) => {
            const p = pageOf(n.id);
            return p >= 0 && Math.min(3, Math.floor((p / rendered.length) * 4)) === q;
        });
        return `${q + 1}:${inQ.filter(isHit).length}/${inQ.length}`;
    });
    console.log(
        `status=ok input_tokens=${usage.input_tokens ?? '?'} cache_read=${usage.cache_read_input_tokens ?? 0} cache_write=${usage.cache_creation_input_tokens ?? 0} output_tokens=${usage.output_tokens ?? '?'} ` +
            `perImage_in=${usage.input_tokens == null ? '?' : (usage.input_tokens / rendered.length).toFixed(1)}`,
    );
    console.log(
        `recall=${hits.length}/${expected.length} byDepth=[${quartiles.join(' ')}]${missing.length ? ` missing=[${missing.join(' ')}]` : ''}`,
    );
    console.log('--- reply ---');
    console.log(reply.slice(0, 3000));
}

main().catch((err) => {
    console.error(`PROTOTYPE failed: ${err.message}`);
    process.exitCode = 1;
});

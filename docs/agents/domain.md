# Domain Docs

How skills consume this repo's domain documentation, and how an ADR gets written.

## Before exploring, read

- **`GLOSSARY.md`** at the repo root.
- **`docs/adr/`**: the decisions that touch the area you're about to work in. `docs/adr/README.md` indexes them by domain.

If either is missing, proceed silently; don't flag its absence.

## Use the glossary's vocabulary

When your output names a domain concept (issue title, refactor proposal, test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids. A missing concept is a note for `/domain-modeling`, not an invention.

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it rather than silently overriding:
> _Contradicts the host facade decision, but worth reopening because…_

## Writing an ADR

Offer one only when all three hold: the decision is hard to reverse, it is surprising without context, and it was a real trade-off. A refactor that only moves code between modules fails the first two; that belongs in the commit message, not in `docs/adr/`.

Use one `NNNN-slug.md` file per decision: a title and one concise paragraph that states the context, decision, and decisive trade-off. Keep decisions independent and index them by domain in `docs/adr/README.md`. Do not add change histories or repeat the number in the title. `npm run lint:contracts` checks the mechanical shape and citation targets.

# Host Facade Isolation

SillyTavern's browser globals and context API drift between releases, so no module reads them directly: every host call goes through one foundation facade that centralizes access, targets required APIs on the current stable release, and gives optional integrations such as the tokenizer, player name, and popups a safe fallback. Direct global access would scatter breaking-change risk across the extension and make host-dependent behavior hard to test; the facade costs one indirection and keeps host churn local.

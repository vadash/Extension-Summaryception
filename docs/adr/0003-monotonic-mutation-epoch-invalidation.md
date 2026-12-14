# Monotonic Mutation Epoch Invalidation

Every summary-store mutation — Snippet or layer content, Preserved Message reconciliation, or Ghosting ownership — advances one monotonic Mutation Epoch; consumers cache derived data keyed by that epoch and re-derive on drift. A monotonic counter gives the same staleness guarantee as an event bus in a single browser context without listener registration, ordering, or leak concerns. The tradeoff is that writers must bump it, which the central commit and ownership helpers make the normal path.

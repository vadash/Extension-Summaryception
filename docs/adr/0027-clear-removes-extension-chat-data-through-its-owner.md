# Clear removes every piece of Extension Chat Data through its owner

Clear removes all Extension Chat Data — the Chat Store, the stable message identifiers, and the message token cache — each shape removed by its writer, so no caller decides ownership by inspecting a key name.

## Considered Options

- **Identifying extension-owned message extras by the `sc_` key prefix** — a naming convention cannot identify which live module owns a key.

## Consequences

A key no live module declares survives Clear, including an `sc_`-prefixed one; there is no prefix sweep or compatibility shim.

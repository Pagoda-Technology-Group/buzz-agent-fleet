# Security Policy

## Local-only design

- `buzz-agent-fleet` publishes nothing to any Nostr relay and makes zero outbound network requests of its own.
- Agent telemetry is read strictly from the decrypted observer stream that Buzz Desktop already exposes to plugins (`ctx.relay.snapshot().session.agentActivity`). The plugin never reads private keys.
- Agent avatar images require a valid `https://` URL with no embedded credentials and render with `referrerPolicy="no-referrer"`.

## Local storage and defense-in-depth redaction

- The Agent Stats daily tally is stored in `localStorage` scoped by community (`megatech.agent-stats:<scope>`). It stores agent public keys, turn/command IDs, timestamps, and model labels; it does not store commands, arguments, or message bodies.
- The Agent Fleet database is stored locally in IndexedDB (`megatech.agent-stats.fleet`) scoped by community, retaining up to 20,000 turn rows for 14 days and tool-call metadata (program or filename only, never arguments) for 48 hours or 50 turns per agent.
- Failed turn errors (up to 2,000 chars), failed tool-call snippets (up to 300 chars), and turn summaries are scrubbed client-side (`scrubText`) before persistence as defense-in-depth against producers that omit upstream redaction.

Pattern-based scrubbing is defense-in-depth, not a formal guarantee. Telemetry producers (such as [`buzz-seat-telemetry`](https://github.com/Pagoda-Technology-Group/buzz-seat-telemetry)) should scrub sensitive text before publishing.

## Reporting a vulnerability

Open a private security advisory on GitHub for `Pagoda-Technology-Group/buzz-agent-fleet` or contact Pagoda Technology Group maintainers directly.

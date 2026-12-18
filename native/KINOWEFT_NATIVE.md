# KinoWeft Code native CLI

This directory contains the native terminal client based on
[`srothgan/claude-code-rust`](https://github.com/srothgan/claude-code-rust).
The Ratatui application remains the presentation and interaction layer. The
Anthropic/Bun bridge is replaced by a Rust `kw-bridge` process that talks to
the KinoWeft gateway.

## Local build

```bash
cd native
cargo build -p kinoweft_bridge --bin kw-bridge --features local-service
cargo build -p claude-code-rust --bin kw
```

The two binaries are emitted to `native/target/debug/kw` and
`native/target/debug/kw-bridge`. A debug `kw` automatically discovers a
neighbouring `kw-bridge`. Set `KINOWEFT_BRIDGE_BIN` when the bridge is stored
elsewhere.

## Gateway selection

The default gateway is the production KinoWeft service. Local development uses
the loopback service:

```bash
KINOWEFT_ORIGIN=http://127.0.0.1:18994 native/target/debug/kw
```

The bridge uses the existing KinoWeft device credential under
`~/.kinoweft-cli`. Authenticate with the existing CLI flow when no credential
is available:

```bash
native/target/debug/kw auth login
```

## Current bridge capabilities

The bridge currently supports gateway authentication, model discovery in the
configured backend order, model switching, effort selection, ask/plan/agent
modes, streaming responses, conversation messages, and read-only workspace
tools for file reading, directory listing, and text search. Tool results are
returned through the upstream TUI's normal tool-call presentation.

Write and command tools remain intentionally gated for the next integration
step. The existing `kinoweft_ai` implementation already contains the
workspace policy and approval primitives needed to add them without exposing
upstream credentials.

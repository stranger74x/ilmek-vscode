# ilmek for VS Code

A minimal, auditable companion extension that connects VS Code to containerized
language servers and formatters via [ilmek](https://github.com/stranger74x/ilmek) shims.

It uses Microsoft's official `vscode-languageclient` over stdio and does one
job: query `ilmek status --project <workspace> --all --json` and launch the
configured shims by explicit `shim_path` (plus `ilmek format-lsp` when format
rules are configured). There is no task-runner UI, no DAP wrapper, no global
`PATH` injection, and no remote server inside your containers.

## Requirements

- [ilmek](https://github.com/stranger74x/ilmek) (`>= v0.7.2`) installed on your
  host (on `PATH`, or configured via `ilmek.binary`).
- Initial setup completed (`ilmek setup`), shims synced (`ilmek sync`), and
  target containers running (`make dev-up`, `ilmek up`, etc.). If you open a
  project in VS Code before starting its container, `ilmek.onlyRunning`
  (`true` by default) quietly skips stopped containers (logged in
  `ilmek: Show Output`) — start the container from VS Code's integrated
  terminal and run **`ilmek: Restart Language Servers`**.

## Commands

- **`ilmek: Restart Language Servers`** (`ilmek.restart`) — re-runs
  `ilmek status --json` and restarts clients (run this after starting a
  container or running `ilmek sync`).
- **`ilmek: Show Output`** (`ilmek.showOutput`) — opens the `ilmek` output
  channel showing which servers started, which were skipped and why, and any
  stderr / `ILMEK_DEBUG=1` trace lines.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `ilmek.binary` | `"ilmek"` | Path to the `ilmek` binary (for example `~/.local/bin/ilmek` if VS Code is started from a desktop menu without `~/.local/bin` on `PATH`). |
| `ilmek.includeUniversal` | `true` | Include routes and formatters from universal `definitions.toml` (`--all`). |
| `ilmek.onlyRunning` | `true` | Only start servers whose target container is currently running. |
| `ilmek.enableFormatLsp` | `true` | Automatically attach [`ilmek format-lsp`](https://github.com/stranger74x/ilmek/blob/main/docs/formatting.md) when format rules are configured. |
| `ilmek.debug` | `false` | Pass `ILMEK_DEBUG=1` to spawned shims and `format-lsp`. |
| `ilmek.servers` | `{}` | Override `languages`, `patterns`, `args`, `enabled`, or `initializationOptions` per shim name, or map custom LSPs not in the [built-in defaults](src/defaults.ts) (universal LSPs including `docker-language-server`, plus all 10 language presets and common alternatives). |

Example custom server mapping in `settings.json`:

```json
{
  "ilmek.servers": {
    "my-custom-lsp": {
      "languages": ["mylang"],
      "patterns": ["*.mylang"],
      "args": ["--stdio"]
    },
    "golangci-lint-langserver": {
      "enabled": false
    }
  }
}
```

## Formatting (`ilmek format-lsp`)

When your project's `.ilmek.toml` (or `~/.config/ilmek/definitions.toml`)
defines `[<container>.format]` rules and `ilmek.enableFormatLsp` is enabled, the
extension automatically attaches `ilmek format-lsp` to the matching file
patterns inside your project and excludes only those covered languages/patterns
from overlapping LSP shims' formatting providers so providers do not conflict
(uncovered languages on the same server keep native LSP formatting).

If you also use built-in VS Code formatters (for example for JSON/TypeScript) or
another extension that provides formatting, you can select `ilmek` as the
default formatter per language in `settings.json`:

```json
{
  "[go]": {
    "editor.defaultFormatter": "stranger74x.ilmek",
    "editor.formatOnSave": true
  }
}
```

See ilmek's [Formatting guide](https://github.com/stranger74x/ilmek/blob/main/docs/formatting.md)
for configuring formatter commands and chains.

## Installation

Download the prebuilt `ilmek-<version>.vsix` from
[Releases](https://github.com/stranger74x/ilmek-vscode/releases) (SHA-256
checksums are in `checksums.txt`) and install it into VS Code:

```sh
code --install-extension ilmek-<version>.vsix
```

## Building and packaging locally (in its own dev container)

All Node/TypeScript build, test, and packaging commands run inside the
self-contained dev container (`ilmek-vscode-dev`) — no host Node.js required:

```sh
make dev-up    # build image if needed, start ilmek-vscode-dev
make deps      # npm install inside the container
make test      # typecheck, bundle dist/extension.js, run unit tests
make package   # produce ilmek-<version>.vsix
```

To use Docker instead of Podman, pass `CONTAINER_ENGINE=docker`.

Install the packaged extension into VS Code:

```sh
code --install-extension ilmek-<version>.vsix
```

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).

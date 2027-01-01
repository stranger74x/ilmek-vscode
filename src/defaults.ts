export interface ServerDefaults {
  /** VS Code language IDs to bind this LSP server to. */
  languages: string[];
  /**
   * Optional filename glob patterns (matched anywhere in the workspace) for
   * languages that stock VS Code does not ship a built-in language ID for
   * (for example `*.toml`, `*.zig`, `go.mod`).
   */
  patterns?: string[];
  /** Default stdio transport arguments required by the language server. */
  args: string[];
}

/**
 * Built-in defaults for language servers shipped by ilmek's universal image
 * and 10 default language presets (plus common alternatives). Users can
 * override or extend any entry via `ilmek.servers` in settings.json without
 * modifying the extension.
 */
export const DEFAULT_SERVERS: Record<string, ServerDefaults> = {
  // Universal container LSPs (default definitions.toml + optional extras)
  "yaml-language-server": {
    languages: ["yaml"],
    args: ["--stdio"],
  },
  "bash-language-server": {
    languages: ["shellscript"],
    args: ["start"],
  },
  "vscode-json-language-server": {
    languages: ["json", "jsonc"],
    args: ["--stdio"],
  },
  "vscode-html-language-server": {
    languages: ["html"],
    args: ["--stdio"],
  },
  "vscode-css-language-server": {
    languages: ["css", "scss", "less"],
    args: ["--stdio"],
  },
  taplo: {
    languages: ["toml"],
    patterns: ["*.toml"],
    args: ["lsp", "stdio"],
  },
  tombi: {
    languages: ["toml"],
    patterns: ["*.toml"],
    args: ["lsp"],
  },
  "docker-language-server": {
    languages: ["dockerfile", "dockercompose", "dockerbake"],
    patterns: [
      "Dockerfile",
      "Dockerfile.*",
      "Containerfile",
      "Containerfile.*",
      "*.containerfile",
      "compose.yaml",
      "compose.yml",
      "compose.*.yaml",
      "compose.*.yml",
      "docker-compose.yaml",
      "docker-compose.yml",
      "docker-compose.*.yaml",
      "docker-compose.*.yml",
      "docker-bake.hcl",
      "docker-bake.json",
    ],
    args: ["start", "--stdio"],
  },
  marksman: {
    languages: ["markdown"],
    args: ["server"],
  },

  // Language preset LSPs (cpp, csharp, go, java, lua, python, ruby, rust, ts, zig)
  gopls: {
    languages: ["go", "go.mod", "go.sum", "go.work"],
    patterns: ["go.mod", "go.sum", "go.work"],
    args: [],
  },
  "golangci-lint-langserver": {
    languages: ["go"],
    args: [],
  },
  "basedpyright-langserver": {
    languages: ["python"],
    args: ["--stdio"],
  },
  "pyright-langserver": {
    languages: ["python"],
    args: ["--stdio"],
  },
  ruff: {
    languages: ["python"],
    args: ["server"],
  },
  ty: {
    languages: ["python"],
    args: ["server"],
  },
  pyrefly: {
    languages: ["python"],
    args: ["lsp"],
  },
  pylsp: {
    languages: ["python"],
    args: [],
  },
  clangd: {
    languages: ["c", "cpp", "objective-c", "objective-cpp", "cuda-cpp"],
    args: [],
  },
  "rust-analyzer": {
    languages: ["rust"],
    args: [],
  },
  "typescript-language-server": {
    languages: [
      "typescript",
      "typescriptreact",
      "javascript",
      "javascriptreact",
    ],
    args: ["--stdio"],
  },
  vtsls: {
    languages: [
      "typescript",
      "typescriptreact",
      "javascript",
      "javascriptreact",
    ],
    args: ["--stdio"],
  },
  biome: {
    languages: [
      "javascript",
      "javascriptreact",
      "typescript",
      "typescriptreact",
      "json",
      "jsonc",
      "css",
    ],
    args: ["lsp-proxy"],
  },
  zls: {
    languages: ["zig"],
    patterns: ["*.zig", "*.zon"],
    args: [],
  },
  "lua-language-server": {
    languages: ["lua"],
    args: [],
  },
  jdtls: {
    languages: ["java"],
    args: [],
  },
  "ruby-lsp": {
    languages: ["ruby"],
    args: [],
  },
  solargraph: {
    languages: ["ruby"],
    args: ["stdio"],
  },
  "csharp-ls": {
    languages: ["csharp"],
    args: [],
  },
};

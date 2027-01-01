import test from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildPlan,
  filterFormattingSelector,
  formatExecError,
  FormattingDocumentFilter,
  IlmekStatus,
  matchBasePattern,
  resolveBinaryPath,
} from "../src/discover";

function sampleStatus(): IlmekStatus {
  return {
    project: "/home/user/myapp",
    shims_dir: "/home/user/.config/ilmek/shims",
    universal: {
      container: "ilmek-universal-myapp-1234",
      state: "running",
      pid: 42,
      running: true,
    },
    routes: [
      {
        name: "gopls",
        source: "project",
        container: "myapp-dev",
        resolved_container: "myapp-dev",
        mount: "/workspaces/myapp",
        state: "running",
        pid: 101,
        running: true,
        shim: "ok",
        shim_path: "/home/user/.config/ilmek/shims/gopls",
      },
      {
        name: "typescript-language-server",
        source: "project",
        container: "myapp-web-dev",
        resolved_container: "myapp-web-dev",
        mount: "/workspaces/myapp",
        state: "stopped",
        running: false,
        shim: "ok",
        shim_path:
          "/home/user/.config/ilmek/shims/typescript-language-server",
      },
      {
        name: "taplo",
        source: "universal",
        container: "universal",
        resolved_container: "ilmek-universal-myapp-1234",
        mount: "/workspaces/myapp",
        state: "running",
        pid: 42,
        running: true,
        shim: "missing",
        shim_path: "/home/user/.config/ilmek/shims/taplo",
      },
      {
        name: "yaml-language-server",
        source: "universal",
        container: "universal",
        resolved_container: "ilmek-universal-myapp-1234",
        mount: "/workspaces/myapp",
        state: "running",
        pid: 42,
        running: true,
        shim: "stale",
        shim_path: "/home/user/.config/ilmek/shims/yaml-language-server",
      },
      {
        name: "bash-language-server",
        source: "universal",
        container: "universal",
        resolved_container: "ilmek-universal-myapp-1234",
        mount: "/workspaces/myapp",
        state: "running",
        pid: 42,
        running: true,
        shim: "ok",
        shim_path: "/home/user/.config/ilmek/shims/bash-language-server",
      },
      {
        name: "custom-lsp",
        source: "project",
        container: "myapp-dev",
        resolved_container: "myapp-dev",
        mount: "/workspaces/myapp",
        state: "running",
        pid: 101,
        running: true,
        shim: "ok",
        shim_path: "/home/user/.config/ilmek/shims/custom-lsp",
      },
    ],
    formatters: [
      {
        pattern: "*.go",
        source: "project",
        container: "myapp-dev",
        resolved_container: "myapp-dev",
        state: "running",
        pid: 101,
        running: true,
        steps: [["goimports"]],
      },
      {
        pattern: "*.ts",
        source: "project",
        container: "myapp-web-dev",
        resolved_container: "myapp-web-dev",
        state: "stopped",
        running: false,
        steps: [["prettier", "--stdin-filepath", "{path}"]],
      },
    ],
  };
}

test("buildPlan starts running known shims, active format-lsp, and defers overlapping LSP formatting", () => {
  const plan = buildPlan(sampleStatus(), {
    ilmekBinary: "ilmek",
    onlyRunning: true,
    enableFormatLsp: true,
    overrides: {},
  });

  assert.equal(plan.servers.length, 3);

  assert.deepEqual(plan.servers[0], {
    id: "ilmek-gopls",
    name: "ilmek: gopls",
    kind: "lsp",
    command: "/home/user/.config/ilmek/shims/gopls",
    args: [],
    languages: ["go", "go.mod", "go.sum", "go.work"],
    patterns: ["go.mod", "go.sum", "go.work"],
    initializationOptions: undefined,
    excludeFormattingPatterns: ["*.go"],
  });

  // bash-language-server does not overlap *.go so keeps its own formatting
  assert.deepEqual(plan.servers[1], {
    id: "ilmek-bash-language-server",
    name: "ilmek: bash-language-server",
    kind: "lsp",
    command: "/home/user/.config/ilmek/shims/bash-language-server",
    args: ["start"],
    languages: ["shellscript"],
    initializationOptions: undefined,
  });

  assert.deepEqual(plan.servers[2], {
    id: "ilmek-format-lsp",
    name: "ilmek: format-lsp",
    kind: "format",
    command: "ilmek",
    args: ["format-lsp"],
    patterns: ["*.go"],
  });

  const skipReasons = Object.fromEntries(
    plan.skipped.map((s) => [s.name, s.reason])
  );
  assert.equal(
    skipReasons["typescript-language-server"],
    "container myapp-web-dev is stopped"
  );
  assert.equal(skipReasons["taplo"], "shim missing (run `ilmek sync`)");
  assert.equal(
    skipReasons["yaml-language-server"],
    "shim stale (run `ilmek sync`)"
  );
  assert.match(skipReasons["custom-lsp"], /no language mapping/);
});

test("buildPlan reports resolved_container and state_detail in skip reasons", () => {
  const st = sampleStatus();
  st.routes = [
    {
      name: "taplo",
      source: "universal",
      container: "universal",
      resolved_container: "ilmek-universal-myapp-1234",
      mount: "/workspaces/myapp",
      state: "unknown",
      state_detail: "container engine not found",
      running: false,
      shim: "ok",
      shim_path: "/home/user/.config/ilmek/shims/taplo",
    },
  ];
  st.formatters = [
    {
      pattern: "*.toml",
      source: "universal",
      container: "universal",
      resolved_container: "ilmek-universal-myapp-1234",
      state: "stopped",
      running: false,
      steps: [["taplo", "fmt", "-"]],
    },
  ];

  const plan = buildPlan(st, {
    ilmekBinary: "ilmek",
    onlyRunning: true,
    enableFormatLsp: true,
    overrides: {},
  });

  assert.equal(plan.servers.length, 0);
  const skipReasons = Object.fromEntries(
    plan.skipped.map((s) => [s.name, s.reason])
  );
  assert.equal(
    skipReasons["taplo"],
    "container universal (ilmek-universal-myapp-1234) is unknown: container engine not found"
  );
  assert.equal(
    skipReasons["format-lsp"],
    "no configured formatter container is running: universal (ilmek-universal-myapp-1234) (stopped)"
  );
});

test("buildPlan respects custom overrides, patterns, disabling, and onlyRunning=false", () => {
  const plan = buildPlan(sampleStatus(), {
    ilmekBinary: "/usr/local/bin/ilmek",
    onlyRunning: false,
    enableFormatLsp: true,
    overrides: {
      gopls: { enabled: false },
      "custom-lsp": {
        patterns: ["*.custom"],
        args: ["--stdio"],
        initializationOptions: { foo: true },
      },
    },
  });

  const byId = Object.fromEntries(plan.servers.map((s) => [s.id, s]));
  assert.equal(byId["ilmek-gopls"], undefined);
  assert.deepEqual(byId["ilmek-typescript-language-server"].args, ["--stdio"]);
  assert.deepEqual(
    byId["ilmek-typescript-language-server"].excludeFormattingPatterns,
    ["*.ts"]
  );
  assert.deepEqual(byId["ilmek-custom-lsp"], {
    id: "ilmek-custom-lsp",
    name: "ilmek: custom-lsp",
    kind: "lsp",
    command: "/home/user/.config/ilmek/shims/custom-lsp",
    args: ["--stdio"],
    patterns: ["*.custom"],
    initializationOptions: { foo: true },
  });
  assert.deepEqual(byId["ilmek-format-lsp"].patterns, ["*.go", "*.ts"]);
});

test("buildPlan skips format-lsp when format_error is present or enableFormatLsp is false", () => {
  const st = sampleStatus();
  st.format_error = "broken pattern";
  const planErr = buildPlan(st, {
    ilmekBinary: "ilmek",
    onlyRunning: true,
    enableFormatLsp: true,
    overrides: {},
  });

  assert.equal(planErr.formatError, "broken pattern");
  assert.equal(
    planErr.servers.find((s) => s.id === "ilmek-format-lsp"),
    undefined
  );
  assert.equal(
    planErr.servers.find((s) => s.id === "ilmek-gopls")
      ?.excludeFormattingPatterns,
    undefined
  );

  const stOk = sampleStatus();
  const planDisabled = buildPlan(stOk, {
    ilmekBinary: "ilmek",
    onlyRunning: true,
    enableFormatLsp: false,
    overrides: {},
  });
  assert.equal(
    planDisabled.servers.find((s) => s.id === "ilmek-format-lsp"),
    undefined
  );
  assert.equal(
    planDisabled.servers.find((s) => s.id === "ilmek-gopls")
      ?.excludeFormattingPatterns,
    undefined
  );
});

test("buildPlan surfaces hidden universal counts when --all is omitted", () => {
  const st = sampleStatus();
  st.hidden_universal_routes = 4;
  st.hidden_universal_broken_shims = 1;
  st.hidden_universal_formatters = 2;

  const plan = buildPlan(st, {
    ilmekBinary: "ilmek",
    onlyRunning: true,
    enableFormatLsp: true,
    overrides: {},
  });

  assert.equal(plan.hiddenUniversalRoutes, 4);
  assert.equal(plan.hiddenUniversalBrokenShims, 1);
  assert.equal(plan.hiddenUniversalFormatters, 2);
});

test("matchBasePattern matches Go path.Match filename globs", () => {
  assert.equal(matchBasePattern("*.go", "main.go"), true);
  assert.equal(matchBasePattern("*.go", "main.ts"), false);
  assert.equal(matchBasePattern("*.[ch]", "foo.c"), true);
  assert.equal(matchBasePattern("*.[ch]", "foo.h"), true);
  assert.equal(matchBasePattern("*.[ch]", "foo.cpp"), false);
  assert.equal(matchBasePattern("Makefile", "Makefile"), true);
  assert.equal(matchBasePattern("Makefile", "Makefile.bak"), false);
  assert.equal(matchBasePattern("*.[!z]*", "a.go"), true);
  assert.equal(matchBasePattern("*.[!z]*", "a.zig"), false);
  assert.equal(matchBasePattern("a[]b]", "a]"), true);
  assert.equal(matchBasePattern("a[]b]", "ab"), true);
  assert.equal(matchBasePattern("a[^]b]", "ac"), true);
  assert.equal(matchBasePattern("a[^]b]", "a]"), false);
});

test("resolveBinaryPath expands ~ and falls back to ilmek", () => {
  assert.equal(resolveBinaryPath("  "), "ilmek");
  assert.equal(resolveBinaryPath("~"), os.homedir());
  assert.equal(
    resolveBinaryPath("~/.local/bin/ilmek"),
    path.join(os.homedir(), ".local/bin/ilmek")
  );
  assert.equal(resolveBinaryPath("/usr/local/bin/ilmek"), "/usr/local/bin/ilmek");
});

test("formatExecError prefers stderr when present", () => {
  const err = Object.assign(new Error("Command failed: ilmek status"), {
    stderr: "ilmek: ~/.config/ilmek is not set up yet: run `ilmek setup` first\n",
  });
  assert.equal(
    formatExecError(err),
    "ilmek: ~/.config/ilmek is not set up yet: run `ilmek setup` first"
  );
});

test("filterFormattingSelector suppresses only covered languages/patterns", () => {
  // typescript-language-server with only *.ts configured in ilmek format-lsp:
  // .ts is delegated to format-lsp, while .tsx/.js/.jsx keep LSP formatting.
  const tsSelector: FormattingDocumentFilter[] = [
    { scheme: "file", language: "typescript" },
    { scheme: "file", language: "typescriptreact" },
    { scheme: "file", language: "javascript" },
    { scheme: "file", language: "javascriptreact" },
  ];
  assert.deepEqual(filterFormattingSelector(tsSelector, ["*.ts"]), [
    { scheme: "file", language: "typescriptreact" },
    { scheme: "file", language: "javascript" },
    { scheme: "file", language: "javascriptreact" },
  ]);

  // gopls with *.go keeps go.mod/go.sum/go.work formatting on gopls.
  const goSelector: FormattingDocumentFilter[] = [
    { scheme: "file", language: "go" },
    { scheme: "file", language: "go.mod" },
    { scheme: "file", pattern: "**/go.mod" },
  ];
  assert.deepEqual(filterFormattingSelector(goSelector, ["*.go"]), [
    { scheme: "file", language: "go.mod" },
    { scheme: "file", pattern: "**/go.mod" },
  ]);

  // Multi-project scoped filter with trailing `/**/*` is judged by language, not `*`.
  const multiProjSelector: FormattingDocumentFilter[] = [
    { scheme: "file", language: "typescript", pattern: "/proj/**/*" },
    { scheme: "file", language: "javascript", pattern: "/proj/**/*" },
  ];
  assert.deepEqual(filterFormattingSelector(multiProjSelector, ["*.ts"]), [
    { scheme: "file", language: "javascript", pattern: "/proj/**/*" },
  ]);

  // Full overlap returns empty selector so no duplicate provider is registered.
  const yamlSelector: FormattingDocumentFilter[] = [
    { scheme: "file", language: "yaml" },
  ];
  assert.deepEqual(filterFormattingSelector(yamlSelector, ["*.yaml"]), []);

  // Narrower formatter pattern (e.g. *.d.ts or app.ts) overlaps broader LSP pattern (*.ts).
  const globSelector: FormattingDocumentFilter[] = [
    { scheme: "file", pattern: "**/*.ts" },
    { scheme: "file", pattern: "**/*.css" },
  ];
  assert.deepEqual(filterFormattingSelector(globSelector, ["*.d.ts"]), [
    { scheme: "file", pattern: "**/*.css" },
  ]);
  assert.deepEqual(filterFormattingSelector(globSelector, ["app.ts"]), [
    { scheme: "file", pattern: "**/*.css" },
  ]);

  // Negated character classes (including ranges) synthesize a non-excluded
  // character so overlap detection works.
  assert.deepEqual(
    filterFormattingSelector(
      [
        { scheme: "file", pattern: "**/*.[!a]s" },
        { scheme: "file", pattern: "**/*.[!a-z]s" },
        { scheme: "file", pattern: "**/*.css" },
      ],
      ["*.[!a]s", "*.[!a-z]s"]
    ),
    [{ scheme: "file", pattern: "**/*.css" }]
  );

  // Wildcard registration expands through fallbackSelector and filters covered entries.
  assert.deepEqual(
    filterFormattingSelector([{ scheme: "file" }], ["*.ts"], tsSelector),
    [
      { scheme: "file", language: "typescriptreact" },
      { scheme: "file", language: "javascript" },
      { scheme: "file", language: "javascriptreact" },
    ]
  );
});

test("buildPlan uses unified docker-language-server defaults", () => {
  const status: IlmekStatus = {
    project: "/home/user/myapp",
    shims_dir: "/home/user/.config/ilmek/shims",
    universal: {
      container: "ilmek-universal-myapp-1234",
      state: "running",
      pid: 42,
      running: true,
    },
    routes: [
      {
        name: "docker-language-server",
        source: "universal",
        container: "universal",
        resolved_container: "ilmek-universal-myapp-1234",
        mount: "/workspaces/myapp",
        state: "running",
        pid: 42,
        running: true,
        shim: "ok",
        shim_path: "/home/user/.config/ilmek/shims/docker-language-server",
      },
    ],
    formatters: [],
  };

  const plan = buildPlan(status, {
    ilmekBinary: "ilmek",
    onlyRunning: true,
    enableFormatLsp: true,
    overrides: {},
  });

  assert.equal(plan.servers.length, 1);
  assert.equal(plan.servers[0].name, "ilmek: docker-language-server");
  assert.deepEqual(plan.servers[0].args, ["start", "--stdio"]);
  assert.deepEqual(plan.servers[0].languages, [
    "dockerfile",
    "dockercompose",
    "dockerbake",
  ]);
  assert.ok(plan.servers[0].patterns?.includes("Containerfile"));
  assert.ok(plan.servers[0].patterns?.includes("*.containerfile"));
  assert.ok(plan.servers[0].patterns?.includes("compose.yaml"));
});

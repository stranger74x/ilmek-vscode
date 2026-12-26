import * as path from "node:path";
import * as vscode from "vscode";
import {
  CloseAction,
  DocumentFilter,
  DocumentFormattingRequest,
  DynamicFeature,
  ErrorAction,
  ErrorHandler,
  LanguageClient,
  LanguageClientOptions,
  RevealOutputChannelOn,
  ServerOptions,
  State,
  StaticFeature,
} from "vscode-languageclient/node";
import {
  buildPlan,
  filterFormattingSelector,
  formatExecError,
  FormattingDocumentFilter,
  IlmekStatus,
  queryIlmekStatus,
  ServerOverride,
  ServerSpec,
} from "./discover";

const STOP_TIMEOUT_MS = 3_000;
const WATCHER_DEBOUNCE_MS = 300;

/**
 * LanguageClient variant used when `ilmek format-lsp` covers a subset (or all)
 * of a server's files. Filters `DocumentFormattingFeature` registrations so
 * covered languages/patterns are handled solely by `ilmek format-lsp`, while
 * uncovered languages on the same server (for example `.js` on
 * `typescript-language-server` when `.ilmek.toml` only formats `*.ts`) keep
 * native LSP formatting.
 */
class FilteredFormattingLanguageClient extends LanguageClient {
  constructor(
    id: string,
    name: string,
    serverOptions: ServerOptions,
    clientOptions: LanguageClientOptions,
    private readonly excludeFormattingPatterns: string[]
  ) {
    super(id, name, serverOptions, clientOptions);
  }

  override registerFeature(
    feature: StaticFeature | DynamicFeature<unknown>
  ): void {
    if (
      "registrationType" in feature &&
      feature.registrationType.method === DocumentFormattingRequest.method
    ) {
      const dyn = feature as DynamicFeature<{
        documentSelector?: (string | FormattingDocumentFilter)[] | null;
      }>;
      const origRegister = dyn.register.bind(dyn);
      const clientSelector = this.clientOptions.documentSelector;
      const fallbackFilters: FormattingDocumentFilter[] = Array.isArray(
        clientSelector
      )
        ? clientSelector.flatMap((f): FormattingDocumentFilter[] => {
            if (typeof f === "string") {
              return [{ language: f }];
            }
            if ("notebook" in f) {
              return [];
            }
            return [
              {
                scheme: f.scheme,
                language: f.language,
                pattern: typeof f.pattern === "string" ? f.pattern : undefined,
              },
            ];
          })
        : [];

      dyn.register = (data) => {
        const rawSelector = data.registerOptions.documentSelector;
        if (!rawSelector || rawSelector.length === 0) {
          return;
        }
        const normalized: FormattingDocumentFilter[] = rawSelector.map((f) =>
          typeof f === "string" ? { language: f } : f
        );
        const filtered = filterFormattingSelector(
          normalized,
          this.excludeFormattingPatterns,
          fallbackFilters
        );
        if (filtered.length === 0) {
          return;
        }
        origRegister({
          ...data,
          registerOptions: {
            ...data.registerOptions,
            documentSelector: filtered,
          },
        });
      };
    }
    super.registerFeature(feature);
  }
}

const activeClients: LanguageClient[] = [];
const clientDisposables: vscode.Disposable[] = [];
let tomlWatchers: vscode.Disposable[] = [];
let outputChannel: vscode.OutputChannel | undefined;

function log(line: string): void {
  if (!disposed && outputChannel) {
    outputChannel.appendLine(line);
  }
}

// Serializes all start/stop transitions and prevents stale in-flight starts
// from leaking clients when restarts overlap or the extension deactivates.
let lifecycleChain: Promise<void> = Promise.resolve();
let currentGeneration = 0;
let disposed = false;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;

interface ExtensionSettings {
  binary: string;
  includeUniversal: boolean;
  onlyRunning: boolean;
  enableFormatLsp: boolean;
  debug: boolean;
  servers: Record<string, ServerOverride>;
}

function readSettings(scope?: vscode.ConfigurationScope): ExtensionSettings {
  const cfg = vscode.workspace.getConfiguration("ilmek", scope);
  const rawBinary = cfg.get<unknown>("binary", "ilmek");
  const binary =
    typeof rawBinary === "string" && rawBinary.trim().length > 0
      ? rawBinary.trim()
      : "ilmek";
  const rawServers = cfg.get<unknown>("servers", {});
  const servers =
    rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
      ? (rawServers as Record<string, ServerOverride>)
      : {};
  return {
    binary,
    includeUniversal: cfg.get<boolean>("includeUniversal", true) !== false,
    onlyRunning: cfg.get<boolean>("onlyRunning", true) !== false,
    enableFormatLsp: cfg.get<boolean>("enableFormatLsp", true) !== false,
    debug: cfg.get<boolean>("debug", false) === true,
    servers,
  };
}

function toPosixGlobPrefix(dir: string): string {
  // Normalize backslashes for Windows paths and escape glob metacharacters in
  // the directory prefix so paths containing brackets/braces match literally.
  // Match Windows drive letters case-insensitively ([cC]:) because Go emits
  // uppercase C:/ while VS Code's Uri.file normalizes to lowercase c:/.
  const posix = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  const escaped = posix.replace(/[[\]{}*?]/g, (ch) => `[${ch}]`);
  return escaped.replace(/^([a-zA-Z]):/, (_m, drive: string) => {
    const lo = drive.toLowerCase();
    const hi = drive.toUpperCase();
    return `[${lo}${hi}]:`;
  });
}

function documentSelectorFor(
  spec: ServerSpec,
  projectRoot: string,
  scopeToProject: boolean
): DocumentFilter[] {
  const filters: DocumentFilter[] = [];
  const projectGlob = toPosixGlobPrefix(projectRoot);

  if (spec.kind === "format") {
    // `ilmek format-lsp` only formats files inside the project root, so always
    // scope its patterns to the project (prevents multi-root cross-talk and
    // avoids matching materialized stdlib files in /tmp/ilmek-cache).
    for (const pattern of spec.patterns ?? []) {
      filters.push({
        scheme: "file",
        pattern: `${projectGlob}/**/${pattern}`,
      });
    }
    return filters;
  }

  if (spec.languages) {
    for (const language of spec.languages) {
      if (scopeToProject) {
        filters.push({
          scheme: "file",
          language,
          pattern: `${projectGlob}/**/*`,
        });
      } else {
        // Leave single-project workspaces unscoped so materialized out-of-project
        // files (e.g. Go stdlib in /tmp/ilmek-cache) still receive hover & nav.
        filters.push({ scheme: "file", language });
      }
    }
  }

  if (spec.patterns) {
    for (const pattern of spec.patterns) {
      filters.push({
        scheme: "file",
        pattern: scopeToProject
          ? `${projectGlob}/**/${pattern}`
          : `**/${pattern}`,
      });
    }
  }

  return filters;
}

function createErrorHandler(
  clientName: string,
  generation: number,
  hasEverRun: () => boolean
): ErrorHandler {
  const crashTimestamps: number[] = [];
  const maxCrashes = 3;
  const windowMs = 3 * 60 * 1000;

  return {
    error(_error, _message, count) {
      if (count === undefined || count <= 3) {
        return { action: ErrorAction.Continue };
      }
      return { action: ErrorAction.Shutdown };
    },
    closed() {
      // Never restart a client from a superseded generation or during shutdown.
      if (disposed || generation !== currentGeneration) {
        return {
          action: CloseAction.DoNotRestart,
          handled: true,
        };
      }
      // Never crash-loop a server that exited before completing initial startup
      // (for example a missing binary or misconfigured LSP inside the container).
      if (!hasEverRun()) {
        return {
          action: CloseAction.DoNotRestart,
          handled: true,
        };
      }

      const now = Date.now();
      crashTimestamps.push(now);
      while (
        crashTimestamps.length > 0 &&
        now - crashTimestamps[0] > windowMs
      ) {
        crashTimestamps.shift();
      }
      if (crashTimestamps.length > maxCrashes) {
        log(
          `  ${clientName} crashed repeatedly; not restarting (run "ilmek: Restart Language Servers" to retry)`
        );
        return {
          action: CloseAction.DoNotRestart,
          handled: true,
        };
      }
      return { action: CloseAction.Restart };
    },
  };
}

async function stopClientSafe(client: LanguageClient): Promise<void> {
  if (client.state === State.Starting) {
    // vscode-languageclient throws if dispose/stop is called while Starting
    // (for example mid-auto-restart); wait up to STOP_TIMEOUT_MS for the
    // transition so deactivate() and restarts don't orphan a starting server.
    const nextState = await new Promise<State | undefined>((resolve) => {
      const timer = setTimeout(() => {
        sub.dispose();
        resolve(undefined);
      }, STOP_TIMEOUT_MS);
      const sub = client.onDidChangeState((e) => {
        if (e.newState !== State.Starting) {
          clearTimeout(timer);
          sub.dispose();
          resolve(e.newState);
        }
      });
    });
    if (nextState !== State.Running) {
      return;
    }
  }
  try {
    await client.dispose(STOP_TIMEOUT_MS);
  } catch (err) {
    log(`error stopping ${client.name}: ${String(err)}`);
  }
}

async function stopAllClients(): Promise<void> {
  const subs = clientDisposables.splice(0, clientDisposables.length);
  for (const sub of subs) {
    sub.dispose();
  }
  const toStop = activeClients.splice(0, activeClients.length);
  await Promise.allSettled(toStop.map((client) => stopClientSafe(client)));
}

interface ResolvedWorkspaceProject {
  folder: vscode.WorkspaceFolder;
  status: IlmekStatus;
  settings: ExtensionSettings;
}

function normalizeProjectKey(projectPath: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? projectPath.toLowerCase()
    : projectPath;
}

async function startForWorkspace(generation: number): Promise<void> {
  await stopAllClients();
  if (disposed || generation !== currentGeneration) {
    return;
  }

  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    log(
      "ilmek: no workspace folder open (single-file mode is unsupported)"
    );
    return;
  }

  const fileFolders = folders.filter((f) => f.uri.scheme === "file");
  const statusResults = await Promise.all(
    fileFolders.map(async (folder) => {
      const settings = readSettings(folder.uri);
      try {
        const status = await queryIlmekStatus(
          settings.binary,
          folder.uri.fsPath,
          settings.includeUniversal
        );
        return { folder, settings, status, err: undefined };
      } catch (err) {
        return { folder, settings, status: undefined, err };
      }
    })
  );

  if (disposed || generation !== currentGeneration) {
    return;
  }

  const seenProjects = new Set<string>();
  const resolved: ResolvedWorkspaceProject[] = [];
  let loggedMissingBinary = false;

  for (const r of statusResults) {
    if (r.err) {
      const code = (r.err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (!loggedMissingBinary) {
          loggedMissingBinary = true;
          log(
            `ilmek: could not find "${r.settings.binary}" on PATH (set "ilmek.binary" in settings.json)`
          );
        }
        continue;
      }
      log(
        `ilmek: status failed for ${r.folder.uri.fsPath}: ${formatExecError(r.err)}`
      );
      continue;
    }

    const key = normalizeProjectKey(r.status!.project);
    if (seenProjects.has(key)) {
      continue;
    }
    seenProjects.add(key);
    resolved.push({ folder: r.folder, status: r.status!, settings: r.settings });
  }

  // Scope selectors and pin workspaceFolder whenever multiple distinct projects
  // are open, or when any workspace folder is non-file / failed status (so
  // vscode-languageclient does not send foreign folders in workspaceFolders and
  // trigger ilmek's different-projects error). Same-project multi-folder
  // workspaces keep workspaceFolder undefined so WorkspaceFoldersFeature and
  // /tmp/ilmek-cache hover keep working.
  const multiProject =
    resolved.length > 1 ||
    folders.length !== fileFolders.length ||
    statusResults.some((r) => r.err !== undefined);
  const startTasks: Promise<void>[] = [];
  let startedCount = 0;

  for (const [projectIndex, { folder, status, settings }] of resolved.entries()) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (settings.debug) {
      env.ILMEK_DEBUG = "1";
    }
    const plan = buildPlan(status, {
      ilmekBinary: settings.binary,
      onlyRunning: settings.onlyRunning,
      enableFormatLsp: settings.enableFormatLsp,
      overrides: settings.servers,
    });

    log(`project: ${plan.project}`);
    if (plan.formatError) {
      log(`  formatters CONFIG ERROR: ${plan.formatError}`);
    }
    if (
      (plan.hiddenUniversalRoutes && plan.hiddenUniversalRoutes > 0) ||
      (plan.hiddenUniversalFormatters && plan.hiddenUniversalFormatters > 0)
    ) {
      const hiddenParts: string[] = [];
      if (plan.hiddenUniversalRoutes && plan.hiddenUniversalRoutes > 0) {
        hiddenParts.push(`${plan.hiddenUniversalRoutes} universal route(s)`);
      }
      if (plan.hiddenUniversalFormatters && plan.hiddenUniversalFormatters > 0) {
        hiddenParts.push(
          `${plan.hiddenUniversalFormatters} universal formatter(s)`
        );
      }
      let note = `  (${hiddenParts.join(" and ")} hidden because ilmek.includeUniversal is false`;
      if (
        plan.hiddenUniversalBrokenShims &&
        plan.hiddenUniversalBrokenShims > 0
      ) {
        note += `; ${plan.hiddenUniversalBrokenShims} universal shim(s) missing or stale — run \`ilmek sync\``;
      }
      note += ")";
      log(note);
    }
    for (const skip of plan.skipped) {
      log(`  skipped ${skip.name}: ${skip.reason}`);
    }

    const projectBase = path.basename(plan.project);

    for (const spec of plan.servers) {
      const clientId = multiProject ? `${spec.id}-${projectIndex}` : spec.id;
      const clientName = multiProject
        ? `${spec.name} (${projectBase})`
        : spec.name;

      const serverOptions: ServerOptions = {
        command: spec.command,
        args: spec.args,
        options: {
          cwd: folder.uri.fsPath,
          env,
        },
      };

      let everRunning = false;
      const clientOptions: LanguageClientOptions = {
        documentSelector: documentSelectorFor(spec, plan.project, multiProject),
        // Only pin workspaceFolder in multi-project workspaces. Leaving it
        // undefined for single-project workspaces lets vscode-languageclient
        // register WorkspaceFoldersFeature (required by yaml/json/bash LSPs).
        workspaceFolder: multiProject ? folder : undefined,
        outputChannel,
        revealOutputChannelOn: RevealOutputChannelOn.Never,
        initializationOptions: spec.initializationOptions,
        initializationFailedHandler: () => false,
        errorHandler: createErrorHandler(
          clientName,
          generation,
          () => everRunning
        ),
      };

      const client =
        spec.excludeFormattingPatterns &&
        spec.excludeFormattingPatterns.length > 0
          ? new FilteredFormattingLanguageClient(
              clientId,
              clientName,
              serverOptions,
              clientOptions,
              spec.excludeFormattingPatterns
            )
          : new LanguageClient(
              clientId,
              clientName,
              serverOptions,
              clientOptions
            );
      clientDisposables.push(
        client.onDidChangeState((e) => {
          if (e.newState === State.Running) {
            everRunning = true;
          }
        })
      );

      const suffix =
        spec.excludeFormattingPatterns &&
        spec.excludeFormattingPatterns.length > 0
          ? ` [formatting for ${spec.excludeFormattingPatterns.join(", ")} delegated to ilmek format-lsp]`
          : "";
      log(
        `  starting ${clientName} (${[spec.command, ...spec.args].join(" ")})${suffix}`
      );

      startTasks.push(
        (async () => {
          try {
            await client.start();
          } catch (err) {
            log(`  failed to start ${clientName}: ${String(err)}`);
            return;
          }

          if (disposed || generation !== currentGeneration) {
            await stopClientSafe(client);
            return;
          }
          activeClients.push(client);
          startedCount++;
        })()
      );
    }
  }

  await Promise.allSettled(startTasks);
  if (!disposed && generation === currentGeneration && resolved.length > 0) {
    log(`ilmek: ${startedCount} language server(s) ready`);
  }
}

function enqueueRestart(reason?: string): Promise<void> {
  if (disposed) {
    return Promise.resolve();
  }
  const generation = ++currentGeneration;
  lifecycleChain = lifecycleChain
    .catch(() => {
      // Keep the chain alive even if an earlier transition threw unexpectedly.
    })
    .then(async () => {
      if (disposed || generation !== currentGeneration) {
        return;
      }
      if (reason) {
        log(reason);
      }
      await startForWorkspace(generation);
    });
  return lifecycleChain;
}

function scheduleDebouncedRestart(reason: string): void {
  if (disposed) {
    return;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    void enqueueRestart(reason);
  }, WATCHER_DEBOUNCE_MS);
}

function rebuildTomlWatchers(): void {
  for (const d of tomlWatchers) {
    d.dispose();
  }
  tomlWatchers = [];
  const folders = vscode.workspace.workspaceFolders ?? [];
  const reloadOnToml = () => {
    scheduleDebouncedRestart(
      "ilmek: .ilmek.toml changed, restarting language servers..."
    );
  };
  for (const folder of folders) {
    if (folder.uri.scheme !== "file") {
      continue;
    }
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, ".ilmek.toml")
    );
    tomlWatchers.push(
      watcher,
      watcher.onDidChange(reloadOnToml),
      watcher.onDidCreate(reloadOnToml),
      watcher.onDidDelete(reloadOnToml)
    );
  }
}

export function activate(context: vscode.ExtensionContext): void {
  disposed = false;
  // Disposed at the end of deactivate() after stopAllClients() finishes so
  // stopping servers do not hit "Channel has been closed" while draining stderr.
  outputChannel = vscode.window.createOutputChannel("ilmek");

  context.subscriptions.push(
    vscode.commands.registerCommand("ilmek.restart", async () => {
      await enqueueRestart("ilmek: restarting language servers...");
    }),
    vscode.commands.registerCommand("ilmek.showOutput", () => {
      outputChannel?.show(true);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("ilmek")) {
        scheduleDebouncedRestart(
          "ilmek: settings changed, restarting language servers..."
        );
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      rebuildTomlWatchers();
      scheduleDebouncedRestart(
        "ilmek: workspace folders changed, restarting language servers..."
      );
    })
  );

  rebuildTomlWatchers();

  // Start servers asynchronously so extension activation completes immediately.
  void enqueueRestart();
}

export async function deactivate(): Promise<void> {
  disposed = true;
  currentGeneration++;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  for (const d of tomlWatchers) {
    d.dispose();
  }
  tomlWatchers = [];
  await lifecycleChain.catch(() => {});
  await stopAllClients();
  outputChannel?.dispose();
  outputChannel = undefined;
}

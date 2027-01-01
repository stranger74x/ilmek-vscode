import { execFile } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_SERVERS } from "./defaults";

const execFileAsync = promisify(execFile);

const STATUS_TIMEOUT_MS = 15_000;

/**
 * Representative filenames per VS Code language ID, used to detect when an
 * active `ilmek format-lsp` pattern overlaps a regular LSP server so that
 * `ilmek format-lsp` acts as the single document formatter without competing
 * with the LSP server's own formatting provider.
 */
const SAMPLE_FILES_BY_LANGUAGE: Record<string, string[]> = {
  c: ["file.c", "file.h"],
  cpp: ["file.cpp", "file.cc", "file.cxx", "file.hpp", "file.hh", "file.h"],
  "cuda-cpp": ["file.cu", "file.cuh"],
  csharp: ["file.cs"],
  css: ["file.css"],
  dockerbake: ["docker-bake.hcl", "docker-bake.json"],
  dockercompose: ["compose.yaml", "compose.yml", "docker-compose.yml"],
  dockerfile: ["Dockerfile", "Containerfile", "app.dockerfile"],
  go: ["file.go"],
  "go.mod": ["go.mod"],
  "go.sum": ["go.sum"],
  "go.work": ["go.work"],
  html: ["file.html", "file.htm"],
  java: ["file.java"],
  javascript: ["file.js", "file.mjs", "file.cjs"],
  javascriptreact: ["file.jsx"],
  json: ["file.json"],
  jsonc: ["file.jsonc"],
  less: ["file.less"],
  lua: ["file.lua"],
  makefile: ["Makefile", "file.mk"],
  markdown: ["file.md", "file.markdown"],
  "objective-c": ["file.m", "file.h"],
  "objective-cpp": ["file.mm", "file.h"],
  python: ["file.py", "file.pyi"],
  ruby: ["file.rb"],
  rust: ["file.rs"],
  scss: ["file.scss"],
  shellscript: ["file.sh", "file.bash", "file.zsh"],
  toml: ["file.toml"],
  typescript: ["file.ts", "file.mts", "file.cts"],
  typescriptreact: ["file.tsx"],
  yaml: ["file.yaml", "file.yml"],
  zig: ["file.zig", "file.zon"],
};

export function resolveBinaryPath(raw: string): string {
  const trimmed = raw.trim() || "ilmek";
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Matches a single filename against an ilmek formatter pattern (Go `path.Match`
 * semantics on basenames: `*`, `?`, `[abc]`, `[a-z]`, `[^a-z]`, `[!a-z]`, `\x`).
 */
export function matchBasePattern(pattern: string, fileName: string): boolean {
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (ch === "\\") {
      if (i + 1 < pattern.length) {
        regex += escapeRegex(pattern[++i]);
      } else {
        return false;
      }
    } else if (ch === "[") {
      const close = findCharClassEnd(pattern, i + 1);
      if (close === -1) {
        return false;
      }
      const rawBody = pattern.slice(i + 1, close);
      const negated = rawBody.startsWith("^") || rawBody.startsWith("!");
      const content = negated ? rawBody.slice(1) : rawBody;
      let escaped = "";
      for (let j = 0; j < content.length; j++) {
        const c = content[j];
        if (c === "\\" && j + 1 < content.length) {
          const next = content[++j];
          escaped += next === "\\" || next === "]" || next === "-" || next === "^"
            ? `\\${next}`
            : next;
        } else if (c === "]" || c === "\\") {
          escaped += `\\${c}`;
        } else {
          escaped += c;
        }
      }
      regex += `[${negated ? "^" : ""}${escaped}]`;
      i = close;
    } else {
      regex += escapeRegex(ch);
    }
  }
  regex += "$";
  try {
    return new RegExp(regex).test(fileName);
  } catch {
    return false;
  }
}

function escapeRegex(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findCharClassEnd(pattern: string, start: number): number {
  let i = start;
  if (i < pattern.length && (pattern[i] === "^" || pattern[i] === "!")) {
    i++;
  }
  if (i < pattern.length && pattern[i] === "]") {
    i++;
  }
  while (i < pattern.length) {
    if (pattern[i] === "\\" && i + 1 < pattern.length) {
      i += 2;
      continue;
    }
    if (pattern[i] === "]") {
      return i;
    }
    i++;
  }
  return -1;
}

export interface FormattingDocumentFilter {
  scheme?: string;
  language?: string;
  pattern?: string;
}

function patternBaseName(glob: string): string {
  const normalized = glob.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? normalized : normalized.slice(slash + 1);
}

function synthesizePatternSample(pattern: string): string {
  return pattern
    .replace(/\[((?:\^|!)?\]?[^\]]*)\]/g, (full, body: string) => {
      for (const ch of "ax0_Z") {
        if (matchBasePattern(full, ch)) {
          return ch;
        }
      }
      if (body.startsWith("^") || body.startsWith("!")) {
        return "a";
      }
      return body[0] ?? "a";
    })
    .replace(/\*/g, "file")
    .replace(/\?/g, "a");
}

function patternOverlapsFormatPattern(glob: string, formatPattern: string): boolean {
  const base = patternBaseName(glob);
  if (!base || base === "*") {
    return true;
  }
  if (base === formatPattern) {
    return true;
  }
  return (
    matchBasePattern(formatPattern, synthesizePatternSample(base)) ||
    matchBasePattern(base, synthesizePatternSample(formatPattern))
  );
}

function languageOverlapsFormatPattern(
  lang: string,
  formatPattern: string
): boolean {
  const samples = SAMPLE_FILES_BY_LANGUAGE[lang] ?? [`file.${lang}`];
  return samples.some((sample) => matchBasePattern(formatPattern, sample));
}

function filterOverlapsFormatPatterns(
  filter: FormattingDocumentFilter,
  excludePatterns: readonly string[]
): boolean {
  if (excludePatterns.length === 0) {
    return false;
  }
  if (filter.language) {
    // Check language samples first so multi-project scoped filters like
    // `{ scheme: "file", language: "javascript", pattern: "/proj/**/*" }`
    // are judged by their language rather than the trailing `*` glob.
    return excludePatterns.some((fp) =>
      languageOverlapsFormatPattern(filter.language!, fp)
    );
  }
  if (filter.pattern) {
    return excludePatterns.some((fp) =>
      patternOverlapsFormatPattern(filter.pattern!, fp)
    );
  }
  return false;
}

/**
 * Returns the subset of `formatPatterns` that overlap any language or filename
 * pattern handled by an LSP server.
 */
function overlappingFormatPatterns(
  languages: string[] | undefined,
  patterns: string[] | undefined,
  formatPatterns: string[]
): string[] {
  if (formatPatterns.length === 0) {
    return [];
  }
  const matched: string[] = [];
  for (const fp of formatPatterns) {
    const byPattern =
      patterns?.some((p) => patternOverlapsFormatPattern(p, fp)) ?? false;
    const byLang =
      languages?.some((lang) => languageOverlapsFormatPattern(lang, fp)) ??
      false;
    if (byPattern || byLang) {
      matched.push(fp);
    }
  }
  return matched;
}

/**
 * Filters a DocumentFormattingFeature `documentSelector` to exclude only the
 * language/pattern entries covered by `ilmek format-lsp`, preserving native
 * LSP formatting for uncovered languages (for example keeping `.js` formatting
 * on `typescript-language-server` when `.ilmek.toml` only formats `*.ts`).
 */
export function filterFormattingSelector<T extends FormattingDocumentFilter>(
  selector: readonly T[],
  excludePatterns: readonly string[],
  fallbackSelector: readonly T[] = []
): T[] {
  if (excludePatterns.length === 0) {
    return [...selector];
  }
  const kept: T[] = [];
  for (const filter of selector) {
    if (!filter.language && !filter.pattern) {
      // Wildcard registration (e.g. `{ scheme: "file" }`): expand to the
      // client's own non-overlapping filters instead of dropping or keeping all.
      for (const fb of fallbackSelector) {
        if (!filterOverlapsFormatPatterns(fb, excludePatterns)) {
          kept.push(fb);
        }
      }
      continue;
    }
    if (!filterOverlapsFormatPatterns(filter, excludePatterns)) {
      kept.push(filter);
    }
  }
  return kept;
}

export type ContainerState = "running" | "stopped" | "unknown";
export type ShimState = "ok" | "missing" | "stale";
export type RouteSource = "project" | "universal";

export interface StatusUniversal {
  container: string;
  state: ContainerState;
  state_detail?: string;
  pid?: number;
  running: boolean;
}

export interface StatusRoute {
  name: string;
  source: RouteSource | string;
  container: string;
  resolved_container: string;
  mount: string;
  state: ContainerState;
  state_detail?: string;
  pid?: number;
  running: boolean;
  shim: ShimState;
  shim_path: string;
}

export interface StatusFormatter {
  pattern: string;
  source: RouteSource | string;
  container: string;
  resolved_container: string;
  state: ContainerState;
  state_detail?: string;
  pid?: number;
  running: boolean;
  steps: string[][];
}

export interface IlmekStatus {
  project: string;
  shims_dir: string;
  universal: StatusUniversal;
  routes: StatusRoute[];
  formatters: StatusFormatter[];
  hidden_universal_routes?: number;
  hidden_universal_broken_shims?: number;
  hidden_universal_formatters?: number;
  format_error?: string;
}

export interface ServerOverride {
  enabled?: boolean;
  languages?: string[];
  patterns?: string[];
  args?: string[];
  initializationOptions?: Record<string, unknown>;
}

export interface PlanOptions {
  ilmekBinary: string;
  onlyRunning: boolean;
  enableFormatLsp: boolean;
  overrides: Record<string, ServerOverride>;
}

export interface ServerSpec {
  id: string;
  name: string;
  kind: "lsp" | "format";
  command: string;
  args: string[];
  languages?: string[];
  patterns?: string[];
  initializationOptions?: Record<string, unknown>;
  /**
   * Active `ilmek format-lsp` patterns that overlap this server's
   * languages/patterns. Only matching selector entries are suppressed from the
   * LSP's DocumentFormattingEditProvider so `ilmek format-lsp` is the sole
   * formatter for covered files while uncovered languages keep LSP formatting.
   */
  excludeFormattingPatterns?: string[];
}

export interface SkippedServer {
  name: string;
  reason: string;
}

export interface DiscoveryPlan {
  project: string;
  servers: ServerSpec[];
  skipped: SkippedServer[];
  formatError?: string;
  hiddenUniversalRoutes?: number;
  hiddenUniversalBrokenShims?: number;
  hiddenUniversalFormatters?: number;
}

function isContainerRunning(entry: {
  state: ContainerState | string;
  running: boolean;
}): boolean {
  return entry.state === "running" && entry.running;
}

function formatContainerLabel(
  container: string,
  resolvedContainer?: string
): string {
  if (resolvedContainer && resolvedContainer !== container) {
    return `${container} (${resolvedContainer})`;
  }
  return container;
}

function formatStateDescription(
  state: ContainerState | string,
  stateDetail?: string
): string {
  if (stateDetail) {
    return `${state}: ${stateDetail}`;
  }
  return state;
}

function formatShimReason(shim: ShimState | string): string {
  if (shim === "missing" || shim === "stale") {
    return `shim ${shim} (run \`ilmek sync\`)`;
  }
  return `shim ${shim}`;
}

export function formatExecError(err: unknown): string {
  const e = err as NodeJS.ErrnoException & {
    stderr?: string | Buffer;
    killed?: boolean;
    signal?: string | null;
  };
  if (e?.stderr) {
    const text =
      typeof e.stderr === "string"
        ? e.stderr.trim()
        : e.stderr.toString("utf8").trim();
    if (text) {
      return text;
    }
  }
  if (e?.killed) {
    return `timed out after ${STATUS_TIMEOUT_MS / 1000}s`;
  }
  return e instanceof Error ? e.message : String(err);
}

export async function queryIlmekStatus(
  ilmekBinary: string,
  projectDir: string,
  includeUniversal: boolean
): Promise<IlmekStatus> {
  const args = ["status", "--project", projectDir, "--json"];
  if (includeUniversal) {
    args.push("--all");
  }
  const { stdout } = await execFileAsync(resolveBinaryPath(ilmekBinary), args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: STATUS_TIMEOUT_MS,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `invalid JSON from \`ilmek status --json\` (is ilmek >= v0.7.2?): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const status = parsed as Partial<IlmekStatus>;
  if (!status || typeof status.project !== "string") {
    throw new Error(
      "unexpected `ilmek status --json` payload (missing project field)"
    );
  }

  return {
    ...(status as IlmekStatus),
    routes: Array.isArray(status.routes) ? status.routes : [],
    formatters: Array.isArray(status.formatters) ? status.formatters : [],
  };
}

/**
 * Converts an `ilmek status --json` payload (v0.7.2+ schema) and user
 * overrides into the exact list of stdio LSP servers to launch plus clear
 * reasons for any skipped entries.
 */
export function buildPlan(
  status: IlmekStatus,
  opts: PlanOptions
): DiscoveryPlan {
  const servers: ServerSpec[] = [];
  const skipped: SkippedServer[] = [];

  // Determine active `ilmek format-lsp` patterns first so overlapping regular
  // LSPs can defer document formatting to `ilmek format-lsp`.
  let formatPatterns: string[] = [];
  const formatters = status.formatters ?? [];
  if (opts.enableFormatLsp && !status.format_error && formatters.length > 0) {
    const activeFormatters = opts.onlyRunning
      ? formatters.filter((f) => isContainerRunning(f))
      : formatters;
    formatPatterns = Array.from(new Set(activeFormatters.map((f) => f.pattern)));
    if (formatPatterns.length === 0 && opts.onlyRunning) {
      const inactiveSummary = Array.from(
        new Set(
          formatters.map(
            (f) =>
              `${formatContainerLabel(f.container, f.resolved_container)} (${formatStateDescription(f.state, f.state_detail)})`
          )
        )
      ).join(", ");
      skipped.push({
        name: "format-lsp",
        reason: `no configured formatter container is running: ${inactiveSummary}`,
      });
    }
  }

  for (const route of status.routes ?? []) {
    const override = opts.overrides[route.name];
    if (override?.enabled === false) {
      skipped.push({ name: route.name, reason: "disabled in ilmek.servers" });
      continue;
    }

    if (route.shim !== "ok") {
      skipped.push({
        name: route.name,
        reason: formatShimReason(route.shim),
      });
      continue;
    }

    if (opts.onlyRunning && !isContainerRunning(route)) {
      const containerLabel = formatContainerLabel(
        route.container,
        route.resolved_container
      );
      const stateDesc = formatStateDescription(route.state, route.state_detail);
      skipped.push({
        name: route.name,
        reason: `container ${containerLabel} is ${stateDesc}`,
      });
      continue;
    }

    const defaults = DEFAULT_SERVERS[route.name];
    const languages = override?.languages ?? defaults?.languages;
    const patterns = override?.patterns ?? defaults?.patterns;
    const hasLanguages = Boolean(languages && languages.length > 0);
    const hasPatterns = Boolean(patterns && patterns.length > 0);

    if (!hasLanguages && !hasPatterns) {
      skipped.push({
        name: route.name,
        reason:
          'no language mapping (configure languages or patterns under "ilmek.servers" in settings.json)',
      });
      continue;
    }

    const args = override?.args ?? defaults?.args ?? [];
    const spec: ServerSpec = {
      id: `ilmek-${route.name}`,
      name: `ilmek: ${route.name}`,
      kind: "lsp",
      command: route.shim_path,
      args,
      initializationOptions: override?.initializationOptions,
    };
    if (hasLanguages) {
      spec.languages = languages;
    }
    if (hasPatterns) {
      spec.patterns = patterns;
    }
    const overlap = overlappingFormatPatterns(
      languages,
      patterns,
      formatPatterns
    );
    if (overlap.length > 0) {
      spec.excludeFormattingPatterns = overlap;
    }
    servers.push(spec);
  }

  if (formatPatterns.length > 0) {
    servers.push({
      id: "ilmek-format-lsp",
      name: "ilmek: format-lsp",
      kind: "format",
      command: resolveBinaryPath(opts.ilmekBinary),
      args: ["format-lsp"],
      patterns: formatPatterns,
    });
  }

  return {
    project: status.project,
    servers,
    skipped,
    formatError: status.format_error || undefined,
    hiddenUniversalRoutes: status.hidden_universal_routes,
    hiddenUniversalBrokenShims: status.hidden_universal_broken_shims,
    hiddenUniversalFormatters: status.hidden_universal_formatters,
  };
}

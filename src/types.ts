/**
 * Shared contracts for all Sentinel modules.
 *
 * This file is FROZEN during parallel implementation (HANDOFF.md rule 1).
 * It contains types, constants, tiny pure helpers on those constants, and
 * typed error classes — no business logic, no I/O.
 *
 * Module map and dependency rules: docs/ARCHITECTURE.md §2.
 */

// ---------------------------------------------------------------------------
// Risk levels
// ---------------------------------------------------------------------------

export const RISK_LEVELS = ['none', 'low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export function riskIndex(level: RiskLevel): number {
  return RISK_LEVELS.indexOf(level);
}

export function riskAtLeast(level: RiskLevel, threshold: RiskLevel): boolean {
  return riskIndex(level) >= riskIndex(threshold);
}

export function maxRisk(levels: readonly RiskLevel[]): RiskLevel {
  let max: RiskLevel = 'none';
  for (const l of levels) if (riskIndex(l) > riskIndex(max)) max = l;
  return max;
}

/** Step a level up/down by `steps`, saturating at the ends. */
export function stepRisk(level: RiskLevel, steps: number): RiskLevel {
  const i = Math.min(RISK_LEVELS.length - 1, Math.max(0, riskIndex(level) + steps));
  return RISK_LEVELS[i] as RiskLevel;
}

// ---------------------------------------------------------------------------
// Actions (adapter output — what the agent is trying to do)
// ---------------------------------------------------------------------------

export type ToolKind = 'exec' | 'file-write' | 'file-read' | 'network' | 'mcp' | 'other';

/** Normalized, agent-agnostic description of one pending tool call. */
export interface AgentAction {
  /** Raw tool name as the agent reports it (e.g. "Bash", "Write", "mcp__github__create_issue"). */
  tool: string;
  kind: ToolKind;
  /** Raw command string — present iff kind === 'exec'. */
  command?: string;
  /** Target file path as given (un-normalized) — present for file-read/file-write tools. */
  filePath?: string;
  /** URL — present for network tools (WebFetch etc.). */
  url?: string;
  /** The complete, untrusted tool_input value (for audit digest/preview and MCP evidence scan). */
  rawInput: unknown;
}

/** Environment the action executes in. All risk/policy path math uses this. */
export interface ActionContext {
  /** Absolute cwd of the agent process (from the hook payload). */
  cwd: string;
  /** Absolute project root: CLAUDE_PROJECT_DIR if set, else derived (see INTEGRATION §2). */
  projectDir: string;
  /** Absolute home directory. */
  home: string;
}

export interface SessionInfo {
  id: string;
  /** Adapter name, e.g. "claude-code". */
  agent: string;
  permissionMode?: string;
  model?: string;
}

/** Result of an executed tool call (PostToolUse). */
export interface ActionOutcome {
  status: 'success' | 'failure';
  /** sha256 digest of the raw result, when one was provided. */
  resultDigest?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Shell parsing (src/shell) — RISK.md §2
// ---------------------------------------------------------------------------

export type TokenKind = 'word' | 'var' | 'substitution' | 'mixed';

export interface Token {
  kind: TokenKind;
  /**
   * For 'word': the literal value after quote/escape processing.
   * For others: the raw source text (never expanded).
   */
  text: string;
  /** True unless this is a pure literal ('word'). Expandable tokens are opaque to matching. */
  expandable: boolean;
}

export interface Redirect {
  /** Operator as written: '>', '>>', '<', '2>', '&>', '>&', '2>&1', ... */
  op: string;
  /** Target token; null for pure fd-duplication (e.g. 2>&1). */
  target: Token | null;
}

export interface SimpleCommand {
  /** argv[0] is the program token. Empty argv never occurs (parser drops empties). */
  argv: Token[];
  redirects: Redirect[];
  /** Leading VAR=value assignments. */
  assignments: Array<{ name: string; value: Token }>;
  /** Original source slice for this command (for evidence/messages). */
  text: string;
  /** Nesting depth: 0 = top level; >0 = inside substitution/subshell. */
  depth: number;
  /**
   * Set by the risk layer's wrapper expansion (NOT by the parser) when this
   * command was derived from another, e.g. the payload of `sudo CMD`,
   * `find -exec CMD`, `xargs CMD`, `sh -c "CMD"`.
   */
  derivedFrom?: 'sudo' | 'find-exec' | 'xargs' | 'sh-c' | 'timeout-env-nice';
}

export type ParseStatus = 'ok' | 'partial' | 'failed';

export interface ParseResult {
  status: ParseStatus;
  /**
   * Top-level pipe chains in source order. Each inner array is one pipeline:
   * commands connected by `|`/`|&`. Sequencing operators (&&, ||, ;, &)
   * separate chains. Empty when status === 'failed'.
   */
  chains: SimpleCommand[][];
  /** ALL simple commands at every depth (chain members + nested). */
  commands: SimpleCommand[];
  /** Human-readable notes explaining partial/failed status. */
  notes: string[];
}

// ---------------------------------------------------------------------------
// Risk assessment (src/risk) — RISK.md
// ---------------------------------------------------------------------------

export type PathScope =
  | 'project'
  | 'project-sensitive'
  | 'home'
  | 'home-sensitive'
  | 'system'
  | 'tmp'
  | 'other';

export interface PathRef {
  /** As written in the command/tool input. */
  raw: string;
  /** Normalized absolute path (lexical resolution only — RISK.md §7). */
  path: string;
  scope: PathScope;
  /** True when the raw form contains unexpanded variables/substitutions. */
  dynamic: boolean;
  /** Sensitivity class name when scope is *-sensitive (e.g. "ssh", "cloud-creds", "sentinel-config"). */
  sensitivity?: string;
}

export interface Finding {
  /** Taxonomy id from RISK.md §3, e.g. "credentials.read". */
  category: string;
  /** Specific detector name, e.g. "sensitive-path-read". */
  detector: string;
  /** Level AFTER modifiers. */
  level: RiskLevel;
  /** One human sentence; lowercase levels; cites evidence. */
  message: string;
  /** Names of modifiers applied, e.g. ["recursive", "outside-project"]. */
  modifiers: string[];
  /** Small string map: path, command, url... whatever grounds the finding. */
  evidence: Record<string, string>;
}

export interface RiskAssessment {
  /** max(findings[].level), 'none' when no findings. */
  level: RiskLevel;
  findings: Finding[];
  /** Every touched path, normalized + classified (policy `paths` matcher input). */
  paths: PathRef[];
  /**
   * Normalized command strings — parsed argv re-joined with single spaces,
   * one per simple command at every depth (policy `commands` matcher input).
   * Expandable tokens appear as their raw source text.
   */
  commands: string[];
  /** argv[0] basenames of literal program tokens (policy `programs` matcher input). */
  programs: string[];
  parseStatus: ParseStatus | 'n/a';
}

// ---------------------------------------------------------------------------
// Policy (src/policy) — POLICY.md
// ---------------------------------------------------------------------------

export type PolicyAction = 'allow' | 'deny' | 'ask';

export interface RiskMatcher {
  at_least?: RiskLevel;
  exactly?: RiskLevel;
}

export interface Matcher {
  tools?: string[];
  programs?: string[];
  commands?: string[];
  paths?: string[];
  categories?: string[];
  risk?: RiskMatcher;
  permission_modes?: string[];
}

export interface PolicyRule {
  id: string;
  description?: string;
  action: PolicyAction;
  reason?: string;
  match: Matcher;
  except?: Matcher;
}

export interface PolicySettings {
  redact_audit: boolean;
  max_input_preview: number;
}

/** A fully resolved (extends-flattened, defaults applied) policy. */
export interface Policy {
  version: 1;
  name: string;
  description?: string;
  default: PolicyAction;
  on_error: PolicyAction;
  settings: PolicySettings;
  rules: PolicyRule[];
  /** Absolute paths of every file in the extends chain, child first. Builtins appear as "builtin:default". */
  sourceFiles: string[];
  /** sha256 hex of the canonical resolved policy (cache key + audit field). */
  hash: string;
}

export interface Decision {
  action: PolicyAction;
  /** Matched rule id, or null when the policy default applied. */
  rule: string | null;
  /** Rule reason if any; for defaults: a fixed explanatory string. */
  reason: string | null;
  policyName: string;
  policyHash: string;
}

export interface PolicyLintIssue {
  level: 'error' | 'warning';
  /** Stable code, e.g. "shadowed-rule", "deny-without-reason", "unscoped-allow". */
  code: string;
  message: string;
  ruleId?: string;
}

// ---------------------------------------------------------------------------
// Audit log (src/audit) — ARCHITECTURE.md §4
// ---------------------------------------------------------------------------

export const GENESIS_HASH = 'sha256:genesis';

/**
 * Canonical on-disk layout, relative to the project root. Single source for
 * every module and doc (ARCHITECTURE §4/§7, INTEGRATION §4/§5).
 */
export const SENTINEL_DIR = '.sentinel';
export const POLICY_FILE = '.sentinel/policy.yaml';
export const AUDIT_DIR = '.sentinel/audit';
export const AUDIT_ACTIVE_FILE = '.sentinel/audit/audit.jsonl';
export const AUDIT_OVERFLOW_FILE = '.sentinel/audit/overflow.jsonl';
export const AUDIT_LOCK_DIR = '.sentinel/audit/.lock';
export const CACHE_DIR = '.sentinel/cache';
/** Cache filename pattern: `policy-<sha256hex>.json` under CACHE_DIR. */
export const policyCacheFile = (hash: string): string => `${CACHE_DIR}/policy-${hash}.json`;

/** Injected clock — pure modules never call Date.now() themselves (HANDOFF rule 6). */
export type Clock = () => Date;

export interface CompactFinding {
  category: string;
  detector: string;
  level: RiskLevel;
  message: string;
}

export interface AuditAction {
  tool: string;
  kind: ToolKind;
  /** Human one-liner, post-redaction (e.g. the normalized command, or "write src/x.ts"). */
  summary: string;
  /** sha256 of the FULL raw tool input, computed BEFORE redaction/truncation. */
  inputDigest: string;
  /** Redacted, truncated (settings.max_input_preview) JSON string of the tool input. */
  inputPreview: string;
  paths: Array<{ path: string; scope: PathScope }>;
}

export type AuditEventKind = 'decision' | 'outcome' | 'session' | 'note';

export interface AuditEntry {
  /** Monotonic across rotations, starting at 1. */
  seq: number;
  /** ISO 8601 with milliseconds, UTC. */
  ts: string;
  event: AuditEventKind;
  session: { id: string; agent: string; permissionMode?: string };
  /** decision + outcome events */
  action?: AuditAction;
  /** decision events */
  risk?: { level: RiskLevel; findings: CompactFinding[] };
  decision?: { action: PolicyAction; rule: string | null; reason: string | null };
  policy?: { name: string; hash: string };
  /** outcome events */
  outcome?: ActionOutcome;
  /** session events */
  sessionEvent?: { kind: 'start' | 'end'; source?: string; endReason?: string; model?: string };
  /** note events (writer-internal occurrences worth recording, e.g. "lock-broken") */
  note?: { kind: string; detail: string };
  /** join key between decision and outcome entries, when the agent provides one */
  links?: { toolUseId?: string };
  /** hash of the previous entry, or GENESIS_HASH for seq 1. Spans file rotations. */
  prev: string;
  /** sha256:<hex> of canonicalJson(entry minus `hash`). */
  hash: string;
}

/**
 * Entries that could not join the chain (lock budget exhausted, disk issues).
 * Written to AUDIT_OVERFLOW_FILE — redacted and truncated identically to
 * chained entries, but carrying no seq/prev/hash by definition.
 */
export type OverflowEntry = Omit<AuditEntry, 'seq' | 'prev' | 'hash'>;

export interface LogFilter {
  last?: number;
  session?: string;
  minRisk?: RiskLevel;
  /** filter by decision action; 'denied' is shorthand used by the CLI for action==='deny'. */
  decision?: PolicyAction;
  /** ISO date or duration like "7d", "24h" (CLI parses to a Date before calling the reader). */
  since?: Date;
  event?: AuditEventKind;
}

export interface VerifyReport {
  ok: boolean;
  entriesChecked: number;
  filesChecked: number;
  /** First problem found, when !ok. */
  firstFailure?: {
    file: string;
    seq: number;
    /** 'hash-mismatch' | 'chain-break' | 'seq-gap' | 'malformed-line' | 'rotation-link' */
    kind: string;
    detail: string;
  };
  /** Total count of failing entries (verification continues past the first failure). */
  failureCount: number;
  /** Entries found in the overflow file (un-chained appends — visible gap, see ARCHITECTURE §4). */
  overflowCount: number;
}

// ---------------------------------------------------------------------------
// Adapter layer (src/adapters) — ARCHITECTURE.md §5
// ---------------------------------------------------------------------------

export type AdapterEventKind = 'pre' | 'post' | 'session-start' | 'session-end';

export interface AdapterEvent {
  kind: AdapterEventKind;
  session: SessionInfo;
  /** Present when kind === 'pre' or 'post'. */
  action?: AgentAction;
  /** Present when kind === 'post'. */
  outcome?: ActionOutcome;
  /** Present when kind === 'post' and the agent supplied a tool_use_id. */
  toolUseId?: string;
  /** For session-start/end: source / end_reason. */
  sessionDetail?: { source?: string; endReason?: string };
  /** cwd reported by the agent. */
  cwd: string;
  /** The raw parsed payload (for best-effort audit on weird shapes). */
  raw: unknown;
}

export interface InstallOptions {
  /** 'project' -> .claude/settings.json, 'local' -> .claude/settings.local.json, 'user' -> ~/.claude/settings.json */
  target: 'project' | 'local' | 'user';
  projectDir: string;
  home: string;
  /** When true, print the would-be diff and change nothing. */
  dryRun: boolean;
  /**
   * Command to register. Default: ["sentinel"]. init may substitute an
   * absolute path when `sentinel` is not resolvable on PATH (INTEGRATION §6).
   */
  command?: string;
}

export interface InstallResult {
  changed: boolean;
  settingsPath: string;
  /** Human summary lines of what was (or would be) added/removed. */
  summary: string[];
  /** Unified-diff-ish preview when dryRun. */
  diff?: string;
}

export interface AgentAdapter {
  readonly name: string;
  /** Parse raw stdin into a normalized event. Throws AdapterParseError. */
  parseEvent(stdin: string): AdapterEvent;
  /**
   * Build the response string the agent expects on stdout for this event,
   * or null when the event type takes no response body.
   */
  toHookResponse(decision: Decision, event: AdapterEvent): string | null;
  install(opts: InstallOptions): InstallResult;
  uninstall(opts: InstallOptions): InstallResult;
}

// ---------------------------------------------------------------------------
// Typed errors (ARCHITECTURE.md §8)
// ---------------------------------------------------------------------------

export class SentinelError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Policy file missing/invalid/unresolvable. `issues` carries schema/lint detail. */
export class PolicyError extends SentinelError {
  constructor(
    message: string,
    public readonly file?: string,
    public readonly issues: PolicyLintIssue[] = [],
  ) {
    super(message);
  }
}

/** Could not acquire the audit lock within the timeout. */
export class AuditLockError extends SentinelError {}

/** Hook stdin was not a recognizable payload for this adapter. */
export class AdapterParseError extends SentinelError {
  constructor(
    message: string,
    public readonly rawDigest?: string,
  ) {
    super(message);
  }
}

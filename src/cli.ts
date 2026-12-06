#!/usr/bin/env node
/**
 * `council` — the Multiagent Council CLI (see docs/USAGE.md).
 *
 * One deterministic entry point for the whole lifecycle: create a run
 * (`init`), verify the environment (`doctor`), drive one bounded engine step
 * (`supervise --advance`), record the approval gate (`approve`), observe
 * (`status`, `tail`, `verify`), stop (`cancel`), and optionally launch the
 * dedicated supervisor worker (`start-supervisor`).
 *
 * Every command accepts `--json` and prints `{ok:true,...}` on success or
 * `{ok:false,error:{code,message,issues?,details?}}` on failure; errors map
 * CouncilError.code to a stable non-zero exit code (see EXIT_BY_CODE). All
 * Orca interaction goes through the real HostAdapter — this file contains no
 * protocol logic and no fake workers.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  SCHEMA_VERSION,
  type AdvanceResult,
  type AgentChoice,
  type ApprovedRoster,
  type CouncilConfig,
  type CouncilError,
  type CouncilErrorCode,
  type CouncilState,
  type HostAdapter,
  type JournalEvent,
  type Participant,
  type PhaseAttempt,
  type Result,
  type Store,
} from './contracts.js';
import {
  CATALOG_EXECUTION_POLICY,
  CATALOG_VERSION,
  LAUNCH_POLICY_HASH,
  describeCatalog,
  resolveAgentLaunch,
  validateAgentChoice,
} from './catalog.js';
import { createEngine } from './engine.js';
import {
  bareEnterArgv,
  buildAgentCommandText,
  DEFAULT_SUBMISSION_PROBE,
  dispatchVerdict,
  extractDispatchInfo,
  extractRequestId,
  createOrcaAdapter,
  isActiveWorkerRow,
  isStaleTerminalCode,
  manualSubmitCommand,
  receiptTurnStart,
  runSubmissionProbe,
  sampleSubmissionSignals,
  submissionProbeOptionsFromWindow,
  workerLedgerRows,
  workerRowTerminalIdentities,
  type OrcaEnvelope,
  type SubmissionProbeOptions,
  type SubmissionProbeResult,
  type SubmissionReadFn,
  parseOrcaEnvelope,
} from './host/orca.js';
import { resolveExecutable, runProcess } from './host/process.js';
import { parseMcpListEnabledNames } from './host/devin-lean.js';
import {
  estimateAdditionalSessions,
  peakCouncilSessions,
  probeHostMemory,
  sessionFootprintFromEnv,
} from './hostmem.js';
import { createPromptBuilder } from './prompts.js';
import * as artifacts from './artifacts.js';
import * as progress from './progress.js';
import { captureSnapshot } from './snapshot.js';
import { createStore, STORE_PATHS } from './store.js';
import {
  buildApprovalBinding,
  canonicalApprovalHash,
  err,
  minViableLaunches,
  parseApprovedRoster,
  resolveConfig,
} from './validation.js';

// ─── Exit codes ──────────────────────────────────────────────────────────────

const EXIT_INTERNAL = 1;
const EXIT_USAGE = 2;

/** Stable CouncilError.code → process exit code mapping. */
const EXIT_BY_CODE: Record<CouncilErrorCode, number> = {
  schema_invalid: EXIT_USAGE,
  config_invalid: EXIT_USAGE,
  roster_invalid: EXIT_USAGE,
  approval_required: 3,
  approval_stale: 3,
  invalid_transition: 4,
  barrier_refused: 5,
  budget_exceeded: 6,
  deadline_exceeded: 7,
  untrusted_output: 8,
  snapshot_drift: 9,
  adapter_error: 10,
  launch_unknown: 11,
  io_error: 12,
  cancelled: 13,
  unsupported: 14,
};

// ─── Small plumbing ──────────────────────────────────────────────────────────

class CliError extends Error {
  readonly error: CouncilError;
  constructor(error: CouncilError) {
    super(error.message);
    this.name = 'CliError';
    this.error = error;
  }
}

function fail(
  code: CouncilErrorCode,
  message: string,
  extra?: { issues?: CouncilError['issues']; details?: Record<string, unknown> },
): never {
  throw new CliError(err(code, message, extra));
}

const unwrap = <T>(r: Result<T>): T => {
  if (!r.ok) throw new CliError(r.error);
  return r.value;
};

/** Crockford base32 ULID — ids must satisfy the contract id charset. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(now = Date.now()): string {
  const bytes = randomBytes(16);
  let out = '';
  let t = now;
  for (let i = 0; i < 10; i += 1) {
    out = CROCKFORD[t % 32] + out;
    t = Math.floor(t / 32);
  }
  for (let i = 0; i < 16; i += 2) {
    const v = bytes.readUInt16BE(i);
    out += CROCKFORD[v % 32] + CROCKFORD[(v >> 5) % 32];
  }
  return out;
}

function usage(msg: string): never {
  return fail('config_invalid', msg, { details: { reason: 'usage' } });
}

interface ParsedFlags {
  json: boolean;
  help?: boolean;
  [k: string]: unknown;
}

function parseFlags(
  command: string,
  argv: readonly string[],
  options: Record<string, { type: 'string' | 'boolean'; default?: string | boolean }>,
): ParsedFlags {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
        ...options,
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (e) {
    usage(`council ${command}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const v = parsed!.values as ParsedFlags;
  if (v.help === true) usage(`council ${command} — see \`council help ${command}\` or docs/USAGE.md`);
  return v;
}

function reqStr(v: ParsedFlags, key: string, flag: string): string {
  const s = v[key];
  if (typeof s !== 'string' || s.length === 0) usage(`missing required ${flag}`);
  return s as string;
}

function optStr(v: ParsedFlags, key: string): string | undefined {
  const s = v[key];
  return typeof s === 'string' && s.length > 0 ? s : undefined;
}

async function readJsonFile(path: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await fsp.readFile(path, 'utf8');
  } catch (e) {
    fail('io_error', `cannot read ${what} ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return JSON.parse(text!);
  } catch (e) {
    fail('schema_invalid', `${what} ${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Quote one token for a verbatim spec command line. Paths are normalized to
 * forward slashes — Node accepts them on every OS and they are literal in
 * both POSIX shells and cmd.exe double-quoted strings. Bare tokens use a
 * shell-safe charset only; anything else is double-quoted unless it contains
 * a character that stays dangerous inside double quotes (`"` `$` `` ` `` `!`
 * `%` `^` `\` or a control char) — those fail loudly instead of ever
 * becoming shell syntax.
 */
const BARE_TOKEN_RE = /^[A-Za-z0-9_./:@-]+$/;
const DQUOTE_UNSAFE_RE = /["$`!%^\\\x00-\x1f]/;

function cmdToken(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  if (BARE_TOKEN_RE.test(normalized)) return normalized;
  if (DQUOTE_UNSAFE_RE.test(normalized)) {
    fail('config_invalid', `path cannot be embedded safely in the supervisor command: ${path}`);
  }
  return `"${normalized}"`;
}

// ─── Host wiring (real adapter, lazily resolved) ─────────────────────────────

function orcaExecutable(): string {
  const cmd = process.env.ORCA_CLI_COMMAND ?? 'orca';
  try {
    return resolveExecutable(cmd);
  } catch (e) {
    fail(
      'adapter_error',
      `orca executable not resolvable (${cmd}): ${e instanceof Error ? e.message : String(e)} — run \`council doctor\` to inspect the environment`,
    );
  }
}

/**
 * Defer Orca executable resolution to the first adapter call. Read-only
 * commands (status/tail/verify) must work where no Orca is installed; commands
 * that do reach the host get an honest adapter_error instead of a constructor
 * crash.
 */
function lazyHost(): HostAdapter {
  let real: HostAdapter | undefined;
  let initError: CouncilError | undefined;
  const get = (): Result<HostAdapter> => {
    if (real !== undefined) return { ok: true, value: real };
    if (initError !== undefined) return { ok: false, error: initError };
    try {
      real = createOrcaAdapter({
        ...(process.env.ORCA_CLI_COMMAND !== undefined
          ? { executablePath: process.env.ORCA_CLI_COMMAND }
          : {}),
        ...(process.env.ORCA_TERMINAL_HANDLE !== undefined
          ? { fromHandle: process.env.ORCA_TERMINAL_HANDLE }
          : {}),
        submissionProbe: submissionProbeFromEnv(),
      });
      return { ok: true, value: real };
    } catch (e) {
      initError = err(
        'adapter_error',
        `cannot create Orca host adapter: ${e instanceof Error ? e.message : String(e)}`,
        { details: { reason: 'adapter_init' } },
      );
      return { ok: false, error: initError };
    }
  };
  const call = <T>(m: (h: HostAdapter) => Promise<Result<T>>): Promise<Result<T>> => {
    const g = get();
    if (!g.ok) return Promise.resolve({ ok: false, error: g.error });
    return m(g.value);
  };
  return {
    createRun: (i) => call((h) => h.createRun(i)),
    createTask: (i) => call((h) => h.createTask(i)),
    launchWorker: (i) => call((h) => h.launchWorker(i)),
    observeWorker: (i) => call((h) => h.observeWorker(i)),
    sendNotification: (i) => call((h) => h.sendNotification(i)),
    requestStop: (i) => call((h) => h.requestStop(i)),
    releaseWorker: (i) => call((h) => h.releaseWorker(i)),
    closeTerminal: (i) =>
      call((h) =>
        h.closeTerminal !== undefined
          ? h.closeTerminal(i)
          : Promise.resolve({ ok: false, error: err('unsupported', 'host cannot close terminals') }),
      ),
    probeSubmission: (i) =>
      call((h) =>
        h.probeSubmission !== undefined
          ? h.probeSubmission(i)
          : Promise.resolve({ ok: false, error: err('unsupported', 'host has no submission check') }),
      ),
    submitPendingInput: (i) =>
      call((h) =>
        h.submitPendingInput !== undefined
          ? h.submitPendingInput(i)
          : Promise.resolve({ ok: false, error: err('unsupported', 'host cannot submit pending input') }),
      ),
  };
}

/**
 * First-turn submission check bounds. COUNCIL_SUBMIT_PROBE_MS (100..120000)
 * sets the window; interval and settle derive from it. Default ~24 s.
 */
function submissionProbeFromEnv(): SubmissionProbeOptions {
  const n = Number(process.env.COUNCIL_SUBMIT_PROBE_MS);
  return Number.isInteger(n) && n >= 100 && n <= 120_000
    ? submissionProbeOptionsFromWindow(n)
    : DEFAULT_SUBMISSION_PROBE;
}

function makeEngine(runDir: string) {
  const store = createStore({ runDir });
  const engine = createEngine({
    store,
    host: lazyHost(),
    prompts: createPromptBuilder(),
    execution: CATALOG_EXECUTION_POLICY,
    leanEnv: {
      worktreeRoot: leanWorktreeRoot,
      listEnabledMcpNames: leanListEnabledMcpNames,
    },
  });
  return { store, engine };
}

// ── Lean-env probe (config.leanMcp) ──────────────────────────────────────────
// Both probes are READ-ONLY host queries the engine cannot make itself (the
// engine stays protocol-pure). `devin mcp list` output is parsed for names
// and enabled/disabled status ONLY — the Command:/URL: detail lines carry
// credentials and are never logged, persisted, or returned.

/** The worker worktree root, resolved from the live Orca terminal identity. */
async function leanWorktreeRoot(): Promise<Result<string>> {
  const args = ['terminal', 'show'];
  const handle = process.env.ORCA_TERMINAL_HANDLE;
  if (handle !== undefined) args.push('--terminal', handle);
  args.push('--json');
  const shown = await tryOrcaCli(args);
  if (!shown.ok) {
    return {
      ok: false,
      error: err(
        'adapter_error',
        `terminal show failed — cannot resolve the worker worktree root: ${shown.error.message}`,
      ),
    };
  }
  const t = asRec(asRec(shown.value)?.terminal ?? shown.value);
  const root = firstStr(t?.worktreePath);
  if (root === undefined) {
    return {
      ok: false,
      error: err(
        'adapter_error',
        'terminal show reported no worktreePath — cannot resolve the worker worktree root',
      ),
    };
  }
  return { ok: true, value: root };
}

/** Enabled MCP server names at the worktree root — names + status only. */
async function leanListEnabledMcpNames(input: { worktreeRoot: string }): Promise<Result<string[]>> {
  let file: string;
  try {
    file = resolveExecutable('devin');
  } catch (e) {
    return {
      ok: false,
      error: err(
        'adapter_error',
        `devin executable not resolvable: ${e instanceof Error ? e.message : String(e)}`,
      ),
    };
  }
  const proc = await runProcess(
    { file, args: ['mcp', 'list'] },
    { cwd: input.worktreeRoot, timeoutMs: 30_000 },
  );
  if (proc.reason !== 'exited' || proc.exitCode !== 0) {
    return {
      ok: false,
      error: err(
        'adapter_error',
        `devin mcp list failed at the worktree root (${proc.reason}${proc.exitCode !== null && proc.exitCode !== undefined ? `, exit ${proc.exitCode}` : ''})`,
      ),
    };
  }
  return { ok: true, value: parseMcpListEnabledNames(proc.stdout) };
}

async function loadRun(store: Store) {
  const st = await store.loadState();
  if (!st.ok) {
    if (st.error.code === 'io_error') {
      fail('io_error', `run directory unreadable or not initialized: ${store.runDir}`, {
        details: st.error.details,
      });
    }
    throw new CliError(st.error);
  }
  return st.value;
}

/**
 * Run one `orca` CLI command through the bounded argv boundary and unwrap the
 * JSON envelope. Uncertain outcomes surface as adapter errors — callers must
 * reconcile, never blind-retry.
 */
async function orcaCli(args: readonly string[], timeoutMs = 60_000): Promise<unknown> {
  return (await orcaCliEnv(args, timeoutMs)).value;
}

/** orcaCli variant that keeps the full envelope — needed for receipt/request
 *  ids that live outside `result` (e.g. terminal create's top-level `id`). */
async function orcaCliEnv(
  args: readonly string[],
  timeoutMs = 60_000,
): Promise<{ value: unknown; envelope: OrcaEnvelope }> {
  const file = orcaExecutable();
  const proc = await runProcess({ file, args }, { timeoutMs });
  if (proc.reason === 'timed_out') {
    fail('adapter_error', `orca ${args.join(' ')} timed out after ${timeoutMs}ms`, {
      details: { adapterCode: 'local_timeout', args: [...args] },
    });
  }
  if (proc.reason === 'spawn_failed') {
    fail('adapter_error', `orca spawn failed: ${proc.stderr}`, {
      details: { adapterCode: 'spawn_failed' },
    });
  }
  const parsed = parseOrcaEnvelope(proc);
  if (parsed.kind === 'json') {
    if (parsed.envelope.ok) return { value: parsed.envelope.result, envelope: parsed.envelope };
    const e = parsed.envelope.error;
    const requestId = extractRequestId(parsed.envelope);
    fail('adapter_error', `orca ${args[0]} ${args[1] ?? ''} failed: ${e?.message ?? 'unknown'}`, {
      details: {
        adapterCode: e?.code ?? 'unknown',
        data: e?.data,
        ...(requestId !== undefined ? { requestId } : {}),
      },
    });
  }
  if (parsed.kind === 'error_line') {
    fail('adapter_error', `orca ${args[0]} failed: ${parsed.error.message}`, {
      details: { adapterCode: parsed.error.code },
    });
  }
  fail('adapter_error', `orca ${args[0]} returned unparseable output (exit ${proc.exitCode})`, {
    details: {
      adapterCode: 'unparsed_output',
      stdoutTail: proc.stdout.slice(-400),
      stderrTail: proc.stderr.slice(-400),
    },
  });
}

/** Non-throwing variant of orcaCli for reads whose failure is itself data. */
async function tryOrcaCli(args: readonly string[], timeoutMs = 60_000): Promise<Result<unknown>> {
  try {
    return { ok: true, value: await orcaCli(args, timeoutMs) };
  } catch (e) {
    if (e instanceof CliError) return { ok: false, error: e.error };
    return {
      ok: false,
      error: err('io_error', `unexpected failure: ${e instanceof Error ? e.message : String(e)}`),
    };
  }
}

/** Non-throwing orcaCliEnv — used by start-supervisor so an issued mutation's
 *  full receipt envelope (request id) is captured whether it lands or not. */
async function tryOrcaCliEnv(
  args: readonly string[],
  timeoutMs = 60_000,
): Promise<Result<{ value: unknown; envelope: OrcaEnvelope }>> {
  try {
    return { ok: true, value: await orcaCliEnv(args, timeoutMs) };
  } catch (e) {
    if (e instanceof CliError) return { ok: false, error: e.error };
    return {
      ok: false,
      error: err('io_error', `unexpected failure: ${e instanceof Error ? e.message : String(e)}`),
    };
  }
}

/** Pull a run id from a run-current / run-use receipt (tolerant of shapes). */
function extractRunId(receipt: unknown): string | null {
  const r = receipt as Record<string, unknown> | null;
  if (r === null || typeof r !== 'object') return null;
  const run = r.run as Record<string, unknown> | undefined;
  const candidates = [r.runId, r.run_id, run?.id, run?.runId, r.id];
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) return c;
  }
  return null;
}

/**
 * Dedicated-supervisor binding: ensure the CALLER terminal coordinates the
 * persisted council child Run. Idempotent — an already-correct binding is
 * left untouched; a missing or stale one is repaired through the documented
 * `orca orchestration run-use --id <run> --from <handle>` under the
 * supervisor's own identity (a coordinator resumes a run it supervises; a
 * worker could never bind its own/ancestor Run and we never target those —
 * only the persisted child Run). Manual driving never calls this: it must
 * not silently steal a live unrelated Run or displace another supervisor.
 * The caller's own prior binding is reported, never overwritten by us — and
 * start-supervisor keeps the primary caller's binding untouched entirely.
 */
async function ensureBoundToRun(
  orcaRunId: string,
  handle: string,
): Promise<{ prior: string | null; rebound: boolean }> {
  // Reads use the verified bare forms under the caller's own injected
  // identity (the handle IS this terminal); --from is only for the mutation.
  const before = await tryOrcaCli(['orchestration', 'run-current', '--json']);
  const prior = before.ok ? extractRunId(before.value) : null;
  if (prior === orcaRunId) return { prior, rebound: false };
  const used = await tryOrcaCli([
    'orchestration',
    'run-use',
    '--id',
    orcaRunId,
    '--from',
    handle,
    '--json',
    '--full',
  ]);
  if (!used.ok) throw new CliError(used.error);
  // run-use is a mutation: verify the intended end state actually took hold.
  const after = await tryOrcaCli(['orchestration', 'run-current', '--json']);
  const nowId = after.ok ? extractRunId(after.value) : null;
  if (nowId !== orcaRunId) {
    fail(
      'adapter_error',
      `run-use returned but this terminal is not verifiably bound to ${orcaRunId} (current: ${nowId ?? 'unverifiable'}) — reconcile the Orca binding before advancing`,
      { details: { adapterCode: 'bind_unverified', orcaRunId } },
    );
  }
  return { prior, rebound: true };
}

/**
 * Gate for --as-supervisor invocations: the caller must carry an Orca
 * terminal identity and must BE the recorded supervisor (or claim the role
 * when none is recorded). Refusing here prevents a second supervisor — or
 * the primary driving manually — from silently displacing the live one.
 */
function requireDedicatedSupervisor(state: CouncilState, handle: string | undefined): string {
  if (handle === undefined || handle.length === 0) {
    fail(
      'config_invalid',
      '--as-supervisor requires an Orca terminal identity (ORCA_TERMINAL_HANDLE); the dedicated supervisor always runs inside Orca',
      { details: { reason: 'missing_terminal_handle' } },
    );
  }
  const recorded = state.supervisor;
  if (recorded !== null && recorded.terminalHandle !== handle) {
    fail(
      'invalid_transition',
      `this run's recorded supervisor is ${recorded.terminalHandle} — refusing to take over another supervisor's run; if the recorded supervisor is dead, replace it via \`council start-supervisor --run <runDir> --replace\` (provably-stale identity only), or run this command from the recorded terminal`,
      { details: { recordedSupervisor: recorded } },
    );
  }
  return handle;
}

// ─── Progress stage-wake seam (src/progress.ts — progress lane) ─────────────
// Thin best-effort wrappers over the progress lane's API v1: recipient
// capture (progress/recipient.json — canonical destination), deduplicated
// stage/lifecycle wakes, the bounded argv helper, and read-only status.
// Every call is non-fatal to the command carrying it: a progress failure is
// reported honestly, never allowed to corrupt the lifecycle step itself.

interface RecipientSelf {
  orcaRunId?: string;
  supervisorHandle?: string;
  councilDispatchIds?: string[];
  councilTerminalHandles?: string[];
}

interface NotifyCapture {
  captured: boolean;
  recipient?: string;
  fallback?: string;
  changed?: boolean;
  reason?: string;
}

/**
 * Persist the initiating orchestrator's wake recipient BEFORE any binding
 * mutation; first durable target wins, explicit override replaces. Never
 * throws.
 */
async function captureRecipientBest(input: {
  runDir: string;
  to?: string;
  callerHandle?: string;
  callerRunId?: string;
  self?: RecipientSelf;
}): Promise<NotifyCapture> {
  try {
    const r = await progress.captureRecipient({
      runDir: input.runDir,
      ...(input.to !== undefined ? { to: input.to } : {}),
      ...(input.callerHandle !== undefined ? { callerHandle: input.callerHandle } : {}),
      ...(input.callerRunId !== undefined ? { callerRunId: input.callerRunId } : {}),
      ...(input.self !== undefined
        ? {
            self: {
              orcaRunId: input.self.orcaRunId ?? null,
              supervisorHandle: input.self.supervisorHandle ?? null,
              councilDispatchIds: input.self.councilDispatchIds ?? [],
              councilTerminalHandles: input.self.councilTerminalHandles ?? [],
            },
          }
        : {}),
    });
    if (!r.ok) return { captured: false, reason: r.error.message };
    return {
      captured: true,
      recipient: r.value.recipient.to,
      ...(r.value.recipient.fallbackTo !== undefined ? { fallback: r.value.recipient.fallbackTo } : {}),
      changed: r.value.changed,
    };
  } catch (e) {
    return { captured: false, reason: `captureRecipient threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Identities a wake recipient must never resolve to, from persisted state. */
function recipientSelfFor(state: CouncilState): RecipientSelf {
  const attempts = state.participants.flatMap((p) => p.attempts);
  return {
    orcaRunId: state.orcaRunId ?? undefined,
    supervisorHandle: state.supervisor?.terminalHandle,
    councilDispatchIds: [
      ...(state.supervisor !== null && state.supervisor.dispatchId !== null ? [state.supervisor.dispatchId] : []),
      ...attempts.map((a) => a.dispatchId).filter((d): d is string => d !== null),
    ],
    councilTerminalHandles: attempts
      .map((a) => a.terminalHandle)
      .filter((h): h is string => typeof h === 'string' && h.length > 0),
  };
}

/**
 * Always-attempt wake capture (init / approve / status): explicit target →
 * caller's bound Run via read-only `orchestration run-current` (attempted
 * whenever the Orca CLI resolves; an unresolvable/failed read is cheap and
 * ignored) → caller terminal handle (ORCA_TERMINAL_HANDLE). First durable
 * target wins; explicit overrides. Without any evidence nothing is touched
 * on disk.
 */
async function captureCallerRecipient(input: {
  runDir: string;
  to?: string;
  self?: RecipientSelf;
}): Promise<NotifyCapture> {
  const cur = await tryOrcaCli(['orchestration', 'run-current', '--json'], 20_000);
  let callerRunId = cur.ok ? extractRunId(cur.value) ?? undefined : undefined;
  if (callerRunId !== undefined && callerRunId === input.self?.orcaRunId) callerRunId = undefined; // never the child Run
  const callerHandle = process.env.ORCA_TERMINAL_HANDLE;
  if (input.to === undefined && callerRunId === undefined && (callerHandle === undefined || callerHandle.length === 0)) {
    return {
      captured: false,
      reason: `no wake evidence — no --notify target, no bound Orca Run (run-current: ${cur.ok ? 'none' : 'unavailable'}) and no ORCA_TERMINAL_HANDLE`,
    };
  }
  return captureRecipientBest({
    runDir: input.runDir,
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(callerHandle !== undefined && callerHandle.length > 0 ? { callerHandle } : {}),
    ...(callerRunId !== undefined ? { callerRunId } : {}),
    ...(input.self !== undefined ? { self: input.self } : {}),
  });
}

/**
 * The prominent no-wake signal: present only when NO recipient is persisted
 * after every capture attempt (an unreadable recipient file counts as none).
 */
async function wakeWarningFor(runDir: string): Promise<string | undefined> {
  try {
    const r = await progress.loadRecipient(runDir);
    if (r.ok && r.value !== null) return undefined;
  } catch {
    /* unreadable → warn */
  }
  return `no wake recipient — this council will not notify you; pass --notify <target> or watch \`council status --run ${cmdToken(runDir)}\``;
}

/** True only when the recipient file reads cleanly as absent/unset. */
async function recipientAbsent(runDir: string): Promise<boolean> {
  try {
    const r = await progress.loadRecipient(runDir);
    return r.ok && r.value === null;
  } catch {
    return false;
  }
}

function describeNotify(n: NotifyCapture): string {
  if (n.recipient === undefined) return `none captured${n.reason !== undefined ? ` (${n.reason})` : ''}`;
  return `${n.recipient}${n.fallback !== undefined ? ` (fallback ${n.fallback})` : ''}`;
}

/**
 * Fire one deduplicated stage/lifecycle wake to the persisted recipient.
 * Durable dedupe in the outbox collapses repeats with the engine's own calls;
 * the returned outcome is reported, never thrown.
 */
async function notifyProgress(runDir: string, event: progress.ProgressEvent): Promise<progress.ProgressNotifyResult | { outcome: 'error'; error: string }> {
  try {
    const notifier = progress.createProgressNotifier({
      runDir,
      sendMail: (i) => lazyHost().sendNotification(i),
    });
    const r = await notifier.notify(event);
    return r.ok ? r.value : { outcome: 'error', error: r.error.message };
  } catch (e) {
    return { outcome: 'error', error: `notify threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Idempotent bounded-helper ensure. The argv-based helper self-exits on a
 * terminal run state; this NEVER runs from read-only commands (status/verify).
 */
async function ensureProgressHelper(runDir: string): Promise<progress.HelperEnsureResult | { state: 'error'; detail: string }> {
  try {
    const r = await progress.ensureHelper({ runDir });
    return r.ok ? r.value : { state: 'error', detail: r.error.message };
  } catch (e) {
    return { state: 'error', detail: `ensureHelper threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Read-only progress status for `council status` — never starts anything. */
async function readProgressStatus(runDir: string): Promise<progress.ProgressStatusView | { error: string } | null> {
  try {
    const r = await progress.progressStatus(runDir);
    return r.ok ? r.value : { error: r.error.message };
  } catch (e) {
    return { error: `progressStatus threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ─── Managed-artifact integrity (src/artifacts.ts — artifacts lane) ─────────
// Read-only audit for verify/status — legacy runs report legacy/untracked,
// never a false "verified".

/** Read-only managed-artifact audit; unavailable ⇒ honest 'untracked'. */
async function verifyManagedBest(
  store: Store,
  events?: readonly JournalEvent[],
): Promise<artifacts.IntegrityAudit | { unavailable: true; reason: string }> {
  try {
    const r = await artifacts.verifyManagedArtifacts(store, events !== undefined ? { events } : {});
    return r.ok ? r.value : { unavailable: true, reason: r.error.message };
  } catch (e) {
    return { unavailable: true, reason: `verifyManagedArtifacts threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ─── Phase deadline mirror (engine.ts phaseDeadlineMs — keep in sync) ────────

/** The per-phase deadline the engine evaluates on advance, for read-only display. */
function phaseDeadlineMsFor(state: CouncilState): number | undefined {
  const d = state.config.deadlines;
  switch (state.status) {
    case 'organising':
      return d.organiserMs;
    case 'independent_review':
      return d.independentMs;
    case 'scribe_notes':
      return d.scribeNotesMs;
    case 'discussing':
      return state.discussion?.stage === 'responses' ? d.responseMs : d.challengeMs;
    case 'synthesising':
      return d.synthesisMs;
    default:
      return undefined;
  }
}

// ─── Worker-ledger custody classifiers ───────────────────────────────────────
// Custody vocabulary is shared with the adapter (src/host/orca.ts): strict
// workerLedgerRows ledger reads, explicit dispatchVerdict outcomes, and
// isActiveWorkerRow lifecycle markers — imported above so the two cannot
// drift. Generic physical markers ('released', 'settled', 'done') without a
// verdict are never proof of safe reuse anywhere below.

/**
 * Strict ledger read for custody decisions — refuse malformed, incomplete or
 * paged receipts rather than let a bad read masquerade as "zero matching
 * workers" and unlock a duplicate launch. Wraps the adapter's workerLedgerRows
 * with our error contract.
 */
function custodyLedgerRows(listed: unknown, scope: string, limit?: number): Record<string, unknown>[] {
  const parsed = workerLedgerRows(listed, { runId: scope, ...(limit !== undefined ? { limit } : {}) });
  if (!parsed.ok) {
    fail('launch_unknown', `worker-list for ${scope} — ${parsed.message}; custody is unproven`, {
      details: { adapterCode: parsed.code },
    });
  }
  if (parsed.nextCursor !== undefined) {
    fail('launch_unknown', `worker-list for ${scope} is paginated — absence on a partial ledger is unproven; re-run with the complete ledger`, {
      details: { adapterCode: 'paged_worker_list' },
    });
  }
  return parsed.rows;
}

function emit(payload: Record<string, unknown>, json: boolean, human: string): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...payload }, null, 2)}\n`);
  } else {
    process.stdout.write(`${human}\n`);
  }
}

function emitError(e: CouncilError, json: boolean): number {
  if (json) {
    const error: Record<string, unknown> = { code: e.code, message: e.message };
    if (e.issues !== undefined) error.issues = e.issues;
    if (e.details !== undefined) error.details = e.details;
    process.stdout.write(`${JSON.stringify({ ok: false, error }, null, 2)}\n`);
  } else {
    let text = `error [${e.code}]: ${e.message}`;
    for (const i of e.issues ?? []) {
      text += `\n  ${i.path}: ${i.message} (${i.code})`;
    }
    process.stderr.write(`${text}\n`);
  }
  return EXIT_BY_CODE[e.code] ?? EXIT_INTERNAL;
}

// ─── council init ────────────────────────────────────────────────────────────

async function cmdInit(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('init', argv, {
    objective: { type: 'string' },
    target: { type: 'string' },
    config: { type: 'string' },
    notify: { type: 'string' },
  });
  const objectivePath = reqStr(v, 'objective', '--objective <file>');
  const targetArg = reqStr(v, 'target', '--target <path>');
  const configPath = optStr(v, 'config');
  const notifyFlag = optStr(v, 'notify');

  let objective: string;
  try {
    objective = (await fsp.readFile(objectivePath, 'utf8')).trim();
  } catch (e) {
    fail('io_error', `cannot read objective file ${objectivePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (objective!.length === 0) fail('config_invalid', `objective file ${objectivePath} is empty`);

  const targetAbs = resolve(targetArg);
  if (!existsSync(targetAbs)) fail('config_invalid', `target does not exist: ${targetAbs}`);

  const rawConfig = configPath === undefined ? undefined : await readJsonFile(configPath, 'config file');
  const cfg = resolveConfig(rawConfig);
  if (!cfg.ok) fail('config_invalid', 'invalid council config', { issues: cfg.issues });
  const config = cfg.value;

  // Fresh runs carry an explicit, complete staff — no silent Devin/bypass
  // defaults. Every choice is validated against the shipped catalog and the
  // catalog execution fingerprint is captured (or an identical supplied one
  // verified) before any run state is created. Legacy runs keep absence.
  if (config.staff === undefined) {
    fail(
      'config_invalid',
      'fresh runs require an explicit complete staff in --config: ' +
        '"staff": {"organiser": <AgentChoice>, "scribe": <AgentChoice>, "supervisor": <AgentChoice>} ' +
        'with agent/model/permissionMode (+ optional effort/profile). ' +
        'Run `council catalog --json` for the supported lanes, postures and selectors.',
      { details: { reason: 'staff_missing' } },
    );
  }
  for (const role of ['organiser', 'scribe', 'supervisor'] as const) {
    const bad = validateAgentChoice(config.staff[role]);
    if (!bad.ok) {
      fail(bad.error.code, `staff.${role}: ${bad.error.message}`, {
        details: { reason: 'staff_invalid', role, choice: config.staff[role] },
      });
    }
  }
  if (config.execution !== undefined) {
    if (
      config.execution.catalogVersion !== CATALOG_VERSION ||
      config.execution.policyHash !== LAUNCH_POLICY_HASH
    ) {
      fail(
        'config_invalid',
        `supplied execution fingerprint ${config.execution.catalogVersion}/${config.execution.policyHash} ` +
          `does not match the shipped catalog ${CATALOG_VERSION}/${LAUNCH_POLICY_HASH} — refusing ` +
          `rather than silently overwriting it`,
        { details: { reason: 'execution_fingerprint_mismatch', supplied: config.execution } },
      );
    }
  } else {
    config.execution = { catalogVersion: CATALOG_VERSION, policyHash: LAUNCH_POLICY_HASH };
  }

  const snap = unwrap(await captureSnapshot(targetAbs));
  const snapshot = snap;

  const runId = `crun_${ulid()}`;
  const councilRoot = process.env.COUNCIL_HOME !== undefined
    ? resolve(process.env.COUNCIL_HOME)
    : join(targetAbs, '.council');
  const runDir = join(councilRoot, 'runs', runId);
  await fsp.mkdir(runDir, { recursive: true });

  const store = createStore({ runDir });
  unwrap(
    await store.initialize({
      runId,
      targetRoot: snapshot.targetRoot,
      objective: objective!,
      config,
      snapshot,
    }),
  );

  const cliPath = fileURLToPath(import.meta.url);
  const advanceCommand = `node ${cmdToken(cliPath)} supervise --run ${cmdToken(runDir)} --advance --as-supervisor --json`;
  const prompts = createPromptBuilder();
  const spec = prompts.supervisor(
    {
      runId,
      runDir,
      targetRoot: snapshot.targetRoot,
      objective: objective!,
      snapshotId: snapshot.snapshotId,
      config,
    },
    { advanceCommand },
  );
  unwrap(await store.writeArtifact('prompts/supervisor.md', spec));

  const meta = {
    schemaVersion: SCHEMA_VERSION,
    runId,
    tool: { name: 'multiagent-council', cli: 'council' },
    node: process.version,
    platform: process.platform,
    createdAt: new Date().toISOString(),
    snapshotId: snapshot.snapshotId,
    launchBudgetFloor: minViableLaunches(config),
  };
  unwrap(await store.writeArtifact('meta.json', `${JSON.stringify(meta, null, 2)}\n`));

  // Wake recipient: the initiating orchestrator is the CALLER — capture its
  // bound Run (or an explicit --notify target) BEFORE any supervisor binding
  // exists, so lifecycle stage wakes keep reaching the primary even if the
  // supervisor identity is later replaced. Read-only run-current is
  // attempted whenever the Orca CLI resolves (not only with a terminal
  // identity); a recipient is never invented or derived later from the
  // dedicated supervisor's own context.
  const notifyRecipient = await captureCallerRecipient({ runDir, to: notifyFlag });
  const wakeWarning = await wakeWarningFor(runDir);
  const initializedWake = await notifyProgress(runDir, { kind: 'stage', status: 'initialized' });

  return {
    payload: {
      runId,
      runDir,
      snapshotId: snapshot.snapshotId,
      config,
      launchBudgetFloor: meta.launchBudgetFloor,
      supervisorSpec: 'prompts/supervisor.md',
      advanceCommand,
      notifyRecipient,
      ...(wakeWarning !== undefined ? { wakeWarning } : {}),
      ...(initializedWake !== null ? { initializedWake } : {}),
      hint: 'launch the supervisor worker with `council start-supervisor --run <runDir>` or per skills/council/SKILL.md, then let it drive `council supervise --advance`',
    },
    human: [
      `run created: ${runId}`,
      `  runDir:    ${runDir}`,
      `  snapshot:  ${snapshot.snapshotId} (${Object.keys(snapshot.files).length} files)`,
      `  seats:     ${config.participants} reviewers from ${config.requestedPerspectives} perspectives`,
      `  budget:    maxLaunches ${config.maxLaunches} (floor ${meta.launchBudgetFloor})`,
      `  leanMcp:   ${config.leanMcp === true ? 'on — .devin stubs will be generated in the worker worktree before the first Devin launch and restored at cleanup' : 'off (opt-in: set "leanMcp": true in the config to slim Devin-lane worker sessions)'}`,
      `  wake recipient: ${describeNotify(notifyRecipient)}`,
      ...(wakeWarning !== undefined ? [`WARNING: ${wakeWarning}`] : []),
      `  supervisor spec written to prompts/supervisor.md`,
      `next: council start-supervisor --run <runDir>  (or launch it manually per skills/council/SKILL.md)`,
    ].join('\n'),
  };
}

// ─── council doctor ──────────────────────────────────────────────────────────

interface DoctorCheck {
  name: string;
  required: boolean;
  /** 'unverified' = the probe could not measure — informational, never gates. */
  status: 'verified' | 'missing' | 'failed' | 'unverified';
  version?: string;
  detail?: string;
}

async function checkCli(
  name: string,
  command: string,
  versionArgs: readonly string[],
  required: boolean,
): Promise<DoctorCheck> {
  let file: string;
  try {
    file = resolveExecutable(command);
  } catch (e) {
    return {
      name,
      required,
      status: 'missing',
      detail: `not on PATH: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const check: DoctorCheck = { name, required, status: 'verified', detail: file };
  if (versionArgs.length > 0) {
    const proc = await runProcess({ file, args: versionArgs }, { timeoutMs: 15_000 });
    if (proc.reason === 'exited' && proc.exitCode === 0) {
      const line = (proc.stdout.trim().split('\n')[0] ?? '').trim();
      if (line.length > 0) check.version = line.slice(0, 120);
    } else {
      check.detail = `${file} (${versionArgs.join(' ')} did not exit 0: ${proc.reason} code=${proc.exitCode})`;
    }
  }
  return check;
}

async function cmdDoctor(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('doctor', argv, {
    config: { type: 'string' },
    run: { type: 'string' },
  });
  const checks: DoctorCheck[] = [];
  // The memory probe spawns powershell on Windows (~1 s); it runs
  // concurrently with the orca status probe below so doctor stays fast.
  const memProbe = probeHostMemory();

  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  checks.push({
    name: 'node',
    required: true,
    status: nodeMajor >= 22 ? 'verified' : 'failed',
    version: process.version,
    detail: nodeMajor >= 22 ? undefined : 'council requires Node.js >= 22',
  });

  // Orca executable + a real status call through the bounded argv boundary.
  const orcaCmd = process.env.ORCA_CLI_COMMAND ?? 'orca';
  let orcaFile: string | undefined;
  try {
    orcaFile = resolveExecutable(orcaCmd);
    checks.push({ name: 'orca', required: true, status: 'verified', detail: orcaFile });
  } catch (e) {
    checks.push({
      name: 'orca',
      required: true,
      status: 'missing',
      detail: `not on PATH: ${e instanceof Error ? e.message : String(e)}`,
    });
  }

  if (orcaFile !== undefined) {
    const proc = await runProcess({ file: orcaFile, args: ['status', '--json'] }, { timeoutMs: 20_000 });
    if (proc.reason === 'timed_out') {
      checks.push({ name: 'orca.status', required: true, status: 'failed', detail: 'timed out after 20s' });
    } else if (proc.reason === 'spawn_failed') {
      checks.push({ name: 'orca.status', required: true, status: 'failed', detail: `spawn failed: ${proc.stderr}` });
    } else if (proc.exitCode === 0) {
      const check: DoctorCheck = { name: 'orca.status', required: true, status: 'verified', detail: 'orca status --json ok' };
      const env = parseOrcaEnvelope(proc);
      if (env.kind === 'json' && env.envelope.ok) {
        const r = env.envelope.result;
        const ver =
          typeof r === 'object' && r !== null
            ? ((r as Record<string, unknown>).version ??
              (r as Record<string, unknown>).appVersion ??
              ((r as Record<string, unknown>).app as Record<string, unknown> | undefined)?.version)
            : undefined;
        if (typeof ver === 'string') check.version = ver;
      }
      checks.push(check);
    } else {
      checks.push({
        name: 'orca.status',
        required: true,
        status: 'failed',
        detail: `exit ${proc.exitCode}: ${(proc.stderr || proc.stdout).slice(-200)}`,
      });
    }
  }

  // Catalog lanes — informational only. No agent CLI is universally required;
  // what matters is whether the SELECTED staff's binaries are present. Binary
  // presence says nothing about authentication, approval, free or unlimited
  // usage — it is PATH visibility, nothing more.
  for (const entry of describeCatalog()) {
    let detail: string;
    let status: DoctorCheck['status'];
    try {
      detail = resolveExecutable(entry.binary);
      status = 'verified';
    } catch (e) {
      detail = `not on PATH: ${e instanceof Error ? e.message : String(e)}`;
      status = 'missing';
    }
    checks.push({
      name: `catalog.${entry.agent}`,
      required: false,
      status,
      detail: `${detail} (postures: ${entry.permissionModes.join('/')}; verification: ${entry.verification})`,
    });
  }

  // Selection readiness — optional --config file or --run directory narrows
  // "ready" to the staff actually chosen. Each role's choice is validated
  // against the shipped catalog; only the selected CLI binaries are required.
  const configPath = optStr(v, 'config');
  const runDir = optStr(v, 'run');
  if (configPath !== undefined && runDir !== undefined) {
    fail('config_invalid', '--config and --run are mutually exclusive');
  }
  let selectedConfig: CouncilConfig | undefined;
  if (runDir !== undefined) {
    const { store } = makeEngine(runDir);
    selectedConfig = (await loadRun(store)).config;
  } else if (configPath !== undefined) {
    const raw = await readJsonFile(configPath, 'config file');
    const cfg = resolveConfig(raw);
    if (!cfg.ok) fail('config_invalid', 'invalid council config', { issues: cfg.issues });
    selectedConfig = cfg.value;
  }
  if (selectedConfig !== undefined) {
    if (selectedConfig.staff === undefined) {
      checks.push({
        name: 'staff',
        required: false,
        status: 'verified',
        detail: 'no staff configured — legacy run (pre-staff Devin lane)',
      });
    } else {
      for (const role of ['organiser', 'scribe', 'supervisor'] as const) {
        const choice = selectedConfig.staff[role];
        const valid = validateAgentChoice(choice);
        if (!valid.ok) {
          checks.push({
            name: `staff.${role}`,
            required: true,
            status: 'failed',
            detail: valid.error.message,
          });
          continue;
        }
        let binaryStatus: DoctorCheck['status'] = 'verified';
        let detail: string;
        try {
          detail = `${choice.agent} binary: ${resolveExecutable(choice.agent)}`;
        } catch {
          binaryStatus = 'missing';
          detail = `${choice.agent} binary not on PATH — seat cannot launch until installed`;
        }
        checks.push({
          name: `staff.${role}`,
          required: true,
          status: binaryStatus,
          detail,
        });
      }
    }
  }

  // Host memory — informational only, never gates `ready`. Reports free RAM
  // (os.freemem) and free commit where the platform can measure it (Windows
  // CIM Win32_OperatingSystem; Linux /proc/meminfo), then estimates how many
  // additional agent sessions fit at a documented per-session footprint.
  // With a selection, it compares against the council's peak retained
  // sessions (participants + scribe + supervisor — the organiser's terminal
  // closes before reviewers launch, and concurrency bounds active work, not
  // idle retained sessions) and warns when the estimate says it will not fit.
  const mem = await memProbe;
  const footprint = sessionFootprintFromEnv();
  const estimate = estimateAdditionalSessions(mem, footprint);
  const fmtMb = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
  const memDetailParts = [
    `RAM ${fmtMb(mem.ramFreeMb)} free of ${fmtMb(mem.ramTotalMb)}` +
      (mem.memAvailableMb !== undefined ? ` (${fmtMb(mem.memAvailableMb)} available)` : ''),
    mem.commitFreeMb !== undefined
      ? `commit ${fmtMb(mem.commitFreeMb)} free of ${fmtMb(mem.commitTotalMb ?? 0)} (${mem.commitSource ?? 'probe'})`
      : `commit unverified: ${mem.commitUnverifiedReason ?? 'no probe'}`,
    `~${estimate.additionalSessions} more agent sessions fit at ~${fmtMb(footprint.commitMb)} commit + ` +
      `~${fmtMb(footprint.ramMb)} RAM each — per-session footprint measured for Devin workers on one Windows host ` +
      `(COUNCIL_SESSION_COMMIT_MB/COUNCIL_SESSION_RAM_MB override)`,
  ];
  const memory: Record<string, unknown> = {
    ramFreeMb: mem.ramFreeMb,
    ramTotalMb: mem.ramTotalMb,
    ...(mem.memAvailableMb !== undefined ? { memAvailableMb: mem.memAvailableMb } : {}),
    ...(mem.commitFreeMb !== undefined
      ? {
          commitFreeMb: mem.commitFreeMb,
          commitTotalMb: mem.commitTotalMb,
          commitSource: mem.commitSource,
        }
      : { commitUnverifiedReason: mem.commitUnverifiedReason }),
    perSessionEstimate: {
      commitMb: footprint.commitMb,
      ramMb: footprint.ramMb,
      basis:
        'one idle Devin worker plus MCP helper processes measured on a single Windows host; ' +
        'override with COUNCIL_SESSION_COMMIT_MB / COUNCIL_SESSION_RAM_MB',
    },
    additionalSessionsEstimated: estimate.additionalSessions,
    limitedBy: estimate.limitedBy,
  };
  let memWarning: string | undefined;
  if (selectedConfig !== undefined) {
    const peakSessions = peakCouncilSessions(selectedConfig);
    const fits = estimate.additionalSessions >= peakSessions;
    memory.peakSessionsRequired = peakSessions;
    memory.fits = fits;
    if (!fits) {
      memWarning =
        `estimated ${estimate.additionalSessions} additional sessions fit but this council peaks at ` +
        `~${peakSessions} retained sessions (${selectedConfig.participants} seats + scribe + supervisor) — ` +
        'close idle agent sessions you do not need, or reduce participants before launching';
      memory.warning = memWarning;
      memDetailParts.push(`WARNING: ${memWarning}`);
    } else {
      memDetailParts.push(
        `council peak ~${peakSessions} retained sessions (${selectedConfig.participants} seats + scribe + supervisor) fits`,
      );
    }
  }
  checks.push({
    name: 'memory',
    required: false,
    // 'unverified' only when this platform's commit probe ran and failed;
    // RAM-only platforms legitimately lack a commit measurement.
    status: mem.commitProbed && mem.commitFreeMb === undefined ? 'unverified' : 'verified',
    detail: memDetailParts.join('; '),
  });

  const ready = checks.every((c) => !c.required || c.status === 'verified');
  return {
    payload: {
      ready,
      catalog: { catalogVersion: CATALOG_VERSION, policyHash: LAUNCH_POLICY_HASH },
      checks,
      memory,
      note:
        'host checks (node, orca) are always required; catalog.* lanes are informational ' +
        'presence only — not authentication, approval, free or unlimited usage. ' +
        'With --config/--run, staff.* checks gate only the SELECTED seats. ' +
        'memory is informational: its session-fit figure is an estimate, never a gate',
    },
    human: [
      `environment: ${ready ? 'READY' : 'NOT READY'}`,
      ...checks.map(
        (c) =>
          `  ${c.status.padEnd(10)} ${c.name}${c.required ? ' (required)' : ''}${c.version ? ` — ${c.version}` : ''}${c.detail ? ` — ${c.detail}` : ''}`,
      ),
    ].join('\n'),
  };
}

// ─── council catalog ─────────────────────────────────────────────────────────

/**
 * Read-only catalog report: version, launch-policy fingerprint, supported
 * argv lanes, posture/profile/model/effort selectors and ACTUAL local binary
 * presence. It launches nothing, contacts no model, inspects no credentials
 * and changes no account settings. Binary presence is PATH visibility only —
 * it does NOT imply the account is authenticated, approved, free, or that
 * usage is unlimited.
 */
async function cmdCatalog(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  parseFlags('catalog', argv, {});
  const agents = describeCatalog().map((entry) => {
    let binary: { present: boolean; path?: string };
    try {
      binary = { present: true, path: resolveExecutable(entry.binary) };
    } catch {
      binary = { present: false };
    }
    return { ...entry, binary };
  });
  return {
    payload: {
      catalogVersion: CATALOG_VERSION,
      policyHash: LAUNCH_POLICY_HASH,
      agents,
      note:
        'binary presence is informational only — it does not imply the account is ' +
        'authenticated, approved, free, or that usage is unlimited',
    },
    human: [
      `catalog ${CATALOG_VERSION} (policy ${LAUNCH_POLICY_HASH.slice(0, 12)}…)`,
      ...agents.map(
        (a) =>
          `  ${a.agent.padEnd(6)} binary ${a.binary} ${a.binary.present ? 'present' : 'MISSING'} — ` +
          `postures ${a.permissionModes.join('/')}; ` +
          `explicit model via ${a.modelFlag}` +
          `${a.effortFlag !== null ? `; ${a.effortFlag} ${(a.effortValues ?? []).join('/')}` : ''}` +
          `${a.profileFlag !== null ? `; ${a.profileFlag} <name>` : ''} ` +
          `[${a.verification}]`,
      ),
      '  note: presence ≠ authenticated/approved/free/unlimited — verify the account before relying on a seat',
    ].join('\n'),
  };
}

// ─── council supervise ───────────────────────────────────────────────────────

const NEXT_HINT: Record<AdvanceResult['action'], string> = {
  progress:
    'internal work remains — invoke `council supervise --run <runDir> --advance` again immediately in the same turn',
  wait: 'nothing to do — end the turn and wait for an Orca wake (mail or worker_done)',
  needs_approval:
    'review <runDir>/roster.proposed.json, write roster.approved.json, run `council approve --run <runDir> --roster <file>`, then nudge the supervisor via `orca orchestration send --to dispatch:<supervisorDispatchId>`',
  finished: 'run is terminal — report the printed outcome (and reportPaths) to the coordinator; after this supervisor settles, the coordinator closes leftover council terminals with `council cleanup --run <runDir>`',
  blocked: 'unrecoverable condition — inspect <runDir>/events.jsonl and decide (fix the cause, `council reconcile` a persisted no-task intent, or `council cancel`)',
};

async function cmdSupervise(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('supervise', argv, {
    run: { type: 'string' },
    advance: { type: 'boolean', default: false },
    'as-supervisor': { type: 'boolean', default: false },
  });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  if (v.advance !== true) {
    usage('council supervise performs one bounded step: pass --advance (see docs/USAGE.md)');
  }

  const { store, engine } = makeEngine(runDir);
  const state = await loadRun(store);
  const handle = process.env.ORCA_TERMINAL_HANDLE;
  const dedicated = v['as-supervisor'] === true;
  let binding: { prior: string | null; rebound: boolean } | null = null;

  if (dedicated) {
    // Dedicated supervision: this terminal IS the run's supervisor. Bind it
    // to the persisted council child Run when a restart left that Run bound
    // to a vanished terminal — a mutation the host requires before any
    // task-create/worker-start can land. Never attempted in manual mode.
    const h = requireDedicatedSupervisor(state, handle);
    if (state.orcaRunId !== null) {
      binding = await ensureBoundToRun(state.orcaRunId, h);
    }
  }

  // Record the supervisor's durable identity so `council approve` can address
  // its wake exactly (writing approval files alone never wakes the agent).
  // A manual advance may record itself only when no DIFFERENT supervisor is
  // recorded — it must never overwrite a live supervisor's identity.
  if (
    handle !== undefined &&
    (dedicated || state.supervisor === null || state.supervisor.terminalHandle === handle)
  ) {
    const identified = await store.withLock(async () => {
      const st = await store.loadState();
      if (!st.ok) return st;
      const s = st.value;
      if (s.supervisor?.terminalHandle === handle && s.supervisor.dispatchId !== null) {
        return { ok: true as const, value: false };
      }
      s.supervisor = {
        terminalHandle: handle,
        dispatchId: s.supervisor?.dispatchId ?? process.env.ORCA_DISPATCH_ID ?? null,
      };
      const w = await store.saveState(s);
      if (!w.ok) return w;
      return { ok: true as const, value: true };
    });
    // Identity persistence is best-effort here: a failure surfaces on the next
    // advance call anyway and must not block the step itself.
    void identified;
  }

  // Recipient backfill (only when the module reports none — never an implicit
  // recapture of a child/self target): the dedicated supervisor's PRIOR Run
  // binding is the parent it was started under; a manual driver's own bound
  // Run is the caller's. Captured here — before engine.advance may create the
  // child Run — still precedes every binding mutation it could affect.
  // A dedicated supervisor IS this terminal: never a recipient or fallback.
  const selfCtx = {
    ...recipientSelfFor(state),
    ...(dedicated && handle !== undefined ? { supervisorHandle: handle } : {}),
  };
  const recipientNow = await readProgressStatus(runDir);
  const hasRecipient =
    recipientNow !== null &&
    !('error' in recipientNow) &&
    recipientNow.recipient !== null;
  if (!hasRecipient) {
    let callerRunId: string | undefined;
    if (binding !== null && binding.prior !== null && binding.prior !== state.orcaRunId) {
      callerRunId = binding.prior;
    } else if (!dedicated) {
      const cur = await tryOrcaCli(['orchestration', 'run-current', '--json']);
      callerRunId = cur.ok ? extractRunId(cur.value) ?? undefined : undefined;
      if (callerRunId === state.orcaRunId) callerRunId = undefined; // never the child Run
    }
    await captureRecipientBest({
      runDir,
      callerHandle: handle,
      callerRunId,
      self: selfCtx,
    });
  }

  const res = unwrap(await engine.advance());

  // Stage wake + bounded progress helper (dedupe collapses the engine's own
  // post-flush calls; a terminal outcome lets the helper self-exit).
  const wake =
    res.action === 'blocked'
      ? await notifyProgress(runDir, { kind: 'blocked', reason: res.note ?? 'advance blocked' })
      : res.action === 'finished'
        ? await notifyProgress(runDir, {
            kind: 'finished',
            outcome: res.outcome ?? 'failed',
            ...(res.reportPaths !== undefined ? { reportPaths: res.reportPaths } : {}),
          })
        : await notifyProgress(runDir, { kind: 'stage', status: res.status });
  const helper =
    res.action === 'finished' ? null : await ensureProgressHelper(runDir);

  return {
    payload: {
      state: res.status,
      action: res.action,
      note: res.note ?? null,
      nextHint: NEXT_HINT[res.action],
      ...(binding !== null ? { binding } : {}),
      ...(res.artifacts !== undefined ? { artifacts: res.artifacts } : {}),
      ...(res.outcome !== undefined ? { outcome: res.outcome } : {}),
      ...(res.reportPaths !== undefined ? { reportPaths: res.reportPaths } : {}),
      ...(wake !== null ? { wake } : {}),
      ...(helper !== null ? { helper } : {}),
      runDir,
    },
    human: [
      `state: ${res.status}   action: ${res.action}`,
      ...(res.note !== undefined ? [`note:  ${res.note}`] : []),
      ...(binding !== null && binding.rebound
        ? [`bound: this terminal now coordinates ${state.orcaRunId} (was ${binding.prior ?? 'unbound'})`]
        : []),
      `next:  ${NEXT_HINT[res.action]}`,
    ].join('\n'),
  };
}

// ─── council reconcile ───────────────────────────────────────────────────────

/** Orca-issued request id shape (uuid form used in refusal receipts). */
const REQUEST_ID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const REQUEST_ID_TEST = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;

function firstStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

function asRec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined;
}

const normWs = (s: string): string => s.replace(/\s+/g, ' ').trim();
const normPath = (s: string): string => s.replace(/\\/g, '/');

/** Engine-identical worker task title (engine.ts launchAttempt). */
function attemptTaskTitle(p: Participant, attempt: PhaseAttempt): string {
  return `council ${attempt.phase}${attempt.round !== null ? ` r${attempt.round}` : ''} ${p.participantId}`;
}

/** Every request id a journaled task-create failure carries (message + payload). */
function journaledRequestIds(event: { payload?: Record<string, unknown> }): string[] {
  const out = new Set<string>();
  const p = event.payload ?? {};
  for (const v of [p.requestId, p.request_id, asRec(p.data)?.orchestrationRequestId]) {
    const m = typeof v === 'string' ? v.match(REQUEST_ID_TEST) : null;
    if (m !== null) out.add(m[0]);
  }
  if (typeof p.message === 'string') {
    for (const m of p.message.matchAll(REQUEST_ID_RE)) out.add(m[0]);
  }
  return [...out];
}

/**
 * task-list rows — refuse malformed or incomplete receipts rather than let a
 * bad read masquerade as "zero matching tasks" and unlock a second create.
 * A receipt must expose an explicit array; every row must be an object with
 * at least one identifiable field (id or spec-ish), else the read is treated
 * as untrusted evidence and reconciliation refuses.
 */
function taskRowsStrict(receipt: unknown, runId: string): Record<string, unknown>[] {
  const r = asRec(receipt);
  const list = r?.tasks ?? r?.items ?? (Array.isArray(receipt) ? receipt : undefined);
  if (!Array.isArray(list)) {
    fail('launch_unknown', `task-list for Run ${runId} returned no task array — the receipt is malformed or incomplete; reconcile manually`, {
      details: { adapterCode: 'malformed_task_list' },
    });
  }
  for (const row of list) {
    if (typeof row !== 'object' || row === null) {
      fail('launch_unknown', `task-list for Run ${runId} contains a non-object row — refusing to treat the read as reliable`, {
        details: { adapterCode: 'malformed_task_list' },
      });
    }
    const identifiable = [
      row.id, row.taskId, row.specFile, row.spec_file, row.specPath, row.spec_path,
      row.spec, row.title, row.taskTitle, row.task,
    ].some((v) => v !== undefined && v !== null);
    if (!identifiable) {
      fail('launch_unknown', `task-list for Run ${runId} contains a row with no task id or spec fields — refusing to treat the read as reliable`, {
        details: { adapterCode: 'incomplete_task_list' },
      });
    }
  }
  return list as Record<string, unknown>[];
}

/**
 * Does a task-list row belong to this exact attempt? Match by the spec-file
 * path the task was created from (tolerant of relocated run dirs), by the
 * full spec text, or by the deterministic task title plus run/participant
 * markers inside the spec text. Anything ambiguous is the caller's problem —
 * never a coin flip.
 */
function taskMatchesAttempt(
  row: Record<string, unknown>,
  ctx: {
    specRel: string;
    specAbsNorm: string;
    expectedSpecNorm: string;
    expectedTitle: string;
    runId: string;
    participantId: string;
  },
): boolean {
  const specRef = firstStr(
    row.specFile, row.spec_file, row.specPath, row.spec_path, row.specfile,
    asRec(row.task)?.specFile, row.file, row.path,
  );
  if (specRef !== undefined) {
    const n = normPath(specRef);
    if (n === ctx.specAbsNorm || n.endsWith(`/${ctx.specRel}`)) return true;
  }
  const specText = firstStr(row.spec, asRec(row.task)?.spec, asRec(row.result)?.spec);
  if (specText !== undefined) {
    if (normWs(specText) === ctx.expectedSpecNorm) return true;
    const title = firstStr(row.title, row.taskTitle, asRec(row.task)?.title);
    if (
      title === ctx.expectedTitle &&
      specText.includes(ctx.runId) &&
      specText.includes(ctx.participantId)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Is the recorded task-create failure a VERIFIED definitive no-effect
 * refusal? Only then may a fresh task be created — a timeout, lost
 * connection, or any generic failure can leave a live task behind, and a
 * request id plus operator confirmation alone does not disprove that.
 * Definitive means: the journaled refusal text explicitly states no change
 * was applied (the host's "Nothing changed" guarantee), an explicit
 * effects:'none' marker, or a structured refused/rejected request state.
 */
function isDefinitiveRefusal(failure: { payload?: Record<string, unknown> }, requestState: string): boolean {
  const p = failure.payload ?? {};
  const d = asRec(p.data);
  const texts = [p.message, d?.message, p.error].filter((x): x is string => typeof x === 'string');
  if (texts.some((t) => /nothing changed/i.test(t))) return true;
  const effects = firstStr(p.effects, d?.effects);
  if (effects !== undefined && /^(none|no[-_]?effects)$/i.test(effects)) return true;
  return ['refused', 'rejected', 'no_effects'].includes(requestState);
}

/**
 * Reconcile a persisted launch intent whose task-create was definitively
 * refused (the "no-task intent" case: intent_recorded, every host id null,
 * engine refusing to retry on its own). Explicit operator confirmation
 * names the Orca request id of the recorded refusal; the host task list is
 * then inspected for a task carrying this attempt's exact spec — a unique
 * match is adopted, and a fresh task-create is allowed ONLY under a verified
 * definitive refusal. The whole read/probe/list/resolve/persist transaction
 * runs inside the store's run lock so a second concurrent reconcile blocks,
 * re-reads state, and sees the persisted taskId — never two task-creates.
 * Any ambiguity, unresolved operation, or present dispatch refuses: never
 * launch twice, never blind-retry.
 */
async function cmdReconcile(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('reconcile', argv, {
    run: { type: 'string' },
    attempt: { type: 'string' },
    'confirm-no-effects': { type: 'string' },
    'as-supervisor': { type: 'boolean', default: false },
  });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const attemptId = reqStr(v, 'attempt', '--attempt <attemptId>');
  const confirm = reqStr(v, 'confirm-no-effects', '--confirm-no-effects <requestId>');
  const dedicated = v['as-supervisor'] === true;

  const { store } = makeEngine(runDir);
  // Serialize the ENTIRE transaction under the run lock. Inner store calls
  // (loadState/readJournal/readArtifact/saveState/appendJournal) run directly
  // inside this lock session — withLock is not reentrant, so nothing below
  // may call it again. CliError is caught into a Result so its specific code
  // survives (a thrown one would be flattened to io_error).
  const txn = await store.withLock(
    async (): Promise<Result<{ payload: Record<string, unknown>; human: string }>> => {
      try {
        return { ok: true, value: await reconcileUnderLock(store, runDir, attemptId, confirm, dedicated) };
      } catch (e) {
        if (e instanceof CliError) return { ok: false, error: e.error };
        return {
          ok: false,
          error: err('io_error', `reconcile failed unexpectedly: ${e instanceof Error ? e.message : String(e)}`),
        };
      }
    },
  );
  return unwrap(txn);
}

async function reconcileUnderLock(
  store: Store,
  runDir: string,
  attemptId: string,
  confirm: string,
  dedicated: boolean,
): Promise<{ payload: Record<string, unknown>; human: string }> {
  const st = await store.loadState();
  if (!st.ok) {
    if (st.error.code === 'io_error') {
      fail('io_error', `run directory unreadable or not initialized: ${store.runDir}`, {
        details: st.error.details,
      });
    }
    throw new CliError(st.error);
  }
  const state = st.value;
  if (state.orcaRunId === null) {
    fail('invalid_transition', 'no Orca Run is recorded for this council run — there is nothing to reconcile against');
  }
  const orcaRunId = state.orcaRunId;

  const located = state.participants
    .flatMap((p) => p.attempts.map((a) => ({ p, a })))
    .find(({ a }) => a.attemptId === attemptId);
  if (located === undefined) {
    fail('config_invalid', `no attempt ${attemptId} in this run`, {
      details: { attempts: state.participants.flatMap((p) => p.attempts.map((a) => a.attemptId)) },
    });
  }
  const { p, a: attempt } = located;

  if (attempt.status !== 'intent_recorded') {
    fail(
      'invalid_transition',
      `attempt ${attemptId} is '${attempt.status}' — reconcile applies only to a persisted no-task launch intent (intent_recorded)`,
      { details: { attemptId, status: attempt.status } },
    );
  }
  if (attempt.taskId !== null || attempt.dispatchId !== null || attempt.terminalHandle !== null) {
    fail(
      'invalid_transition',
      `attempt ${attemptId} already carries task/dispatch/terminal ids — a launch may exist; reconcile through worker observation, never relaunch`,
      { details: { attemptId, taskId: attempt.taskId, dispatchId: attempt.dispatchId, terminalHandle: attempt.terminalHandle } },
    );
  }

  const journal = unwrap(await store.readJournal());
  const failureEvent = [...journal].reverse().find(
    (e) => e.type === 'error' && e.payload?.op === 'task-create' && e.payload.attemptId === attemptId,
  );
  if (failureEvent === undefined) {
    fail(
      'invalid_transition',
      `no failed task-create is journaled for ${attemptId} — the engine guard does not apply; run \`council supervise --advance\` instead`,
    );
  }
  const recordedIds = journaledRequestIds(failureEvent);
  if (recordedIds.length === 0) {
    fail(
      'launch_unknown',
      `the recorded task-create failure for ${attemptId} carries no Orca request id — its outcome cannot be confirmed a definitive no-effect refusal; inspect events.jsonl seq ${failureEvent.seq} and reconcile manually before any retry`,
      { details: { attemptId, journalSeq: failureEvent.seq } },
    );
  }
  if (!recordedIds.includes(confirm)) {
    fail('config_invalid', `--confirm-no-effects ${confirm} does not match the recorded task-create failure request id(s): ${recordedIds.join(', ')}`, {
      details: { attemptId, recordedRequestIds: recordedIds },
    });
  }

  const handle = process.env.ORCA_TERMINAL_HANDLE;
  let binding: { prior: string | null; rebound: boolean } | null = null;
  if (dedicated) {
    const h = requireDedicatedSupervisor(state, handle);
    binding = await ensureBoundToRun(orcaRunId, h);
  }

  // Advisory request ledger: 'completed' forces the adopt-only path, 'pending'
  // refuses outright; every other answer (or an unreadable one) defers to the
  // authoritative task-list scan below.
  let requestState = 'unread';
  const probe = await tryOrcaCli([
    'orchestration', 'request-show', '--request', confirm, '--json',
  ]);
  if (probe.ok) {
    requestState = firstStr(asRec(probe.value)?.state, asRec(probe.value)?.status) ?? 'unknown';
    if (requestState === 'pending' || requestState === 'in_progress') {
      fail(
        'launch_unknown',
        `request ${confirm} is still ${requestState} — the task-create may yet land; resolve it before any retry`,
        { details: { attemptId, requestId: confirm } },
      );
    }
  }
  const completed = requestState === 'completed' || requestState === 'done';

  const specRel = `specs/${attemptId}.md`;
  const specRead = await store.readArtifact(specRel);
  if (!specRead.ok) {
    fail('io_error', `expected spec artifact ${specRel} is missing — cannot verify a matching host task; reconcile manually`, {
      details: { attemptId },
    });
  }
  const expectedSpecNorm = normWs(specRead.value);
  const expectedTitle = attemptTaskTitle(p, attempt);
  const specAbsNorm = normPath(resolve(runDir, specRel));

  const listed = await tryOrcaCli([
    'orchestration', 'task-list', '--run', orcaRunId, '--full', '--json',
  ]);
  if (!listed.ok) {
    // An unreadable task ledger means the attempt's host state is unknown —
    // refuse rather than risk a second task for the same intent.
    throw new CliError(listed.error);
  }
  const rows = taskRowsStrict(listed.value, orcaRunId);
  const matches = rows.filter((row) =>
    taskMatchesAttempt(row, {
      specRel,
      specAbsNorm,
      expectedSpecNorm,
      expectedTitle,
      runId: state.runId,
      participantId: p.participantId,
    }),
  );
  const matchIds = matches
    .map((row) => firstStr(row.id, row.taskId, asRec(row.task)?.id))
    .filter((x): x is string => typeof x === 'string');

  let taskId: string;
  let resolution: 'adopted' | 'created';
  if (matches.length > 1) {
    fail(
      'launch_unknown',
      `${matches.length} host tasks match attempt ${attemptId} (${matchIds.join(', ')}) — refusing to pick; inspect \`orca orchestration task-list --run ${orcaRunId} --full\` and reconcile manually`,
      { details: { attemptId, matches: matchIds } },
    );
  } else if (matches.length === 1) {
    const found = matchIds[0];
    if (found === undefined) {
      fail('launch_unknown', `the matching host task for ${attemptId} exposes no task id — reconcile manually`, {
        details: { attemptId },
      });
    }
    taskId = found;
    resolution = 'adopted';
  } else if (completed) {
    fail(
      'launch_unknown',
      `request ${confirm} is recorded completed but no host task matches ${attemptId} — investigate before any retry`,
      { details: { attemptId, requestId: confirm } },
    );
  } else if (!isDefinitiveRefusal(failureEvent, requestState)) {
    // A uuid + operator confirmation + empty list is NOT proof of no-effects:
    // a timed-out or otherwise generic failure may have left a live task.
    // Adoption above stays allowed; creation needs the definitive refusal.
    fail(
      'launch_unknown',
      `the recorded task-create failure for ${attemptId} is not a verified definitive no-effect refusal (request ${confirm}, state '${requestState}') — a timed-out or generic failure may have created a task anyway; inspect the request ledger and \`task-list --run ${orcaRunId} --full\` manually, or adopt a matching task`,
      { details: { attemptId, requestId: confirm, requestState } },
    );
  } else {
    // Verified definitive refusal + zero matching tasks: exactly one fresh task.
    const created = await lazyHost().createTask({
      runId: orcaRunId,
      specFilePath: resolve(runDir, specRel),
      title: expectedTitle,
    });
    if (!created.ok) {
      // Keep the engine guard armed for this attempt — the failed retry is
      // journaled exactly like the original failure.
      unwrap(
        await store.appendJournal([
          {
            ts: new Date().toISOString(),
            type: 'error',
            actor: 'engine',
            phase: attempt.phase,
            participantId: p.participantId,
            payload: {
              op: 'task-create',
              attemptId,
              code: created.error.code,
              message: created.error.message,
            },
          },
        ]),
      );
      throw new CliError(created.error);
    }
    taskId = created.value.taskId;
    resolution = 'created';
  }

  // Persist the real task id before any launch: the engine's null-task guard
  // is bypassed only by this journaled reconciliation, never erased. Already
  // inside the run lock — re-check the attempt is still the null-task intent
  // in case anything raced the outer reads.
  const st2 = await store.loadState();
  if (!st2.ok) throw new CliError(st2.error);
  const cur = st2.value.participants
    .find((pp) => pp.participantId === p.participantId)
    ?.attempts.find((a) => a.attemptId === attemptId);
  if (cur === undefined || cur.status !== 'intent_recorded' || cur.taskId !== null) {
    fail(
      'invalid_transition',
      `attempt ${attemptId} changed during reconciliation — aborting; re-inspect before retry`,
      { details: { attemptId } },
    );
  }
  cur.taskId = taskId;
  unwrap(await store.saveState(st2.value));
  unwrap(
    await store.appendJournal([
      {
        ts: new Date().toISOString(),
        type: 'task.created',
        actor: 'engine',
        phase: attempt.phase,
        participantId: p.participantId,
        payload: { attemptId, taskId, scope: 'task', reconciled: resolution, confirmedRequestId: confirm },
      },
    ]),
  );

  const advance = `council supervise --run ${cmdToken(runDir)} --advance --as-supervisor --json`;
  return {
    payload: {
      attemptId,
      participantId: p.participantId,
      resolution,
      taskId,
      orcaRunId,
      requestState,
      confirmedRequestId: confirm,
      ...(binding !== null ? { binding } : {}),
      next: advance,
      note: `attempt reconciled (${resolution}); run the advance command to launch the worker on this task — do not relaunch`,
    },
    human: [
      `reconciled ${attemptId}: ${resolution} task ${taskId}`,
      ...(binding !== null && binding.rebound
        ? [`  bound this terminal to ${orcaRunId} (was ${binding.prior ?? 'unbound'})`]
        : []),
      `  next: ${advance}`,
    ].join('\n'),
  };
}

// ─── council approve ─────────────────────────────────────────────────────────

async function cmdApprove(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('approve', argv, {
    run: { type: 'string' },
    roster: { type: 'string' },
    note: { type: 'string' },
    notify: { type: 'string' },
  });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const rosterPath = reqStr(v, 'roster', '--roster <file>');
  const note = optStr(v, 'note');
  const notifyFlag = optStr(v, 'notify');

  const { store, engine } = makeEngine(runDir);
  const state = await loadRun(store);

  const proposedR = await store.readProposedRoster();
  if (!proposedR.ok) {
    fail('approval_required', 'no proposed roster on record; the organiser must finish first', {
      details: { reason: proposedR.error.message },
    });
  }
  const raw = await readJsonFile(rosterPath, 'roster file');
  const parsed = parseApprovedRoster(raw, {
    runId: state.runId,
    proposed: proposedR.value,
    config: { participants: state.config.participants },
  });
  if (!parsed.ok) fail('roster_invalid', `roster file ${rosterPath} failed validation`, { issues: parsed.issues });
  const roster: ApprovedRoster = parsed.value;

  const baseApprover =
    process.env.ORCA_TERMINAL_HANDLE ?? process.env.USER ?? process.env.USERNAME ?? 'cli';
  // The contract caps approval.approver at 128 chars (validation.ts
  // parseApprovalRecord) — a longer note must be truncated here, not at 200,
  // or the persisted record fails schema validation. The approver identity
  // stays intact: truncation can only ever eat into the note tail.
  const approver = (note === undefined ? baseApprover : `${baseApprover} — ${note}`).slice(0, 128);

  // Wake recipient (approver is the initiating orchestrator's side): capture
  // BEFORE the engine's own approval wake so it reaches a fresh recipient.
  const notifyRecipient = await captureCallerRecipient({ runDir, to: notifyFlag, self: recipientSelfFor(state) });
  const wakeWarning = await wakeWarningFor(runDir);

  const res = unwrap(await engine.approve({ roster, approver }));

  // Approval is a lifecycle stage — wake the persisted initiating
  // orchestrator (dedupe collapses the engine's own notify). This is the
  // PRIMARY-side notice, NOT the supervisor wake.
  const approvalWake = await notifyProgress(runDir, { kind: 'approval', approver });

  // The engine already attempted the bounded supervisor wake inside
  // approve — a journaled `mail.sent` (kind 'approval-wake') addressed to
  // the recorded supervisor Dispatch (dispatch:<id>), else the bound council
  // child Run (run:<id>) or the recorded supervisor terminal. Read its
  // journaled outcome (and host errorCode/error, when present) — that
  // durable record, not this print, is the evidence of what was attempted.
  // A file write alone is never an Orca wake, but this send already happened.
  const journal = unwrap(await store.readJournal());
  const wakeEvents = journal.filter(
    (e) => e.type === 'mail.sent' && e.payload?.kind === 'approval-wake' && e.payload.outcome !== 'intent',
  );
  const lastWake = wakeEvents.length > 0 ? wakeEvents[wakeEvents.length - 1] : null;
  const supervisorWake: Record<string, unknown> =
    lastWake === null
      ? { outcome: 'none', detail: 'no approval-wake mail is journaled' }
      : {
          to: lastWake.payload?.to,
          outcome: lastWake.payload?.outcome ?? 'unknown',
          ...(typeof lastWake.payload?.reason === 'string' ? { reason: lastWake.payload.reason } : {}),
          ...(typeof lastWake.payload?.errorCode === 'string' ? { errorCode: lastWake.payload.errorCode } : {}),
          ...(typeof lastWake.payload?.error === 'string' ? { error: lastWake.payload.error } : {}),
          ...(typeof lastWake.payload?.requestId === 'string' ? { requestId: lastWake.payload.requestId } : {}),
        };

  const supDispatch = state.supervisor?.dispatchId;
  const wakeCommand =
    supDispatch !== null && supDispatch !== undefined
      ? `orca orchestration send --to dispatch:${supDispatch} --subject "approval recorded" --body "approval.json written for run ${state.runId}; run council supervise --advance"`
      : null;
  const supervisorWakeWord =
    supervisorWake.outcome === 'sent'
      ? `sent → ${supervisorWake.to}`
      : supervisorWake.outcome === 'skipped'
        ? `skipped (${supervisorWake.reason})`
        : supervisorWake.outcome === 'none'
          ? 'none journaled'
          : `${supervisorWake.outcome}${supervisorWake.to !== undefined ? ` → ${supervisorWake.to}` : ''}${supervisorWake.reason !== undefined ? ` (${supervisorWake.reason})` : ''}${supervisorWake.errorCode !== undefined ? ` [${supervisorWake.errorCode}]` : ''}${supervisorWake.error !== undefined ? ` — ${supervisorWake.error}` : ''} — verify delivery before relying on it`;
  return {
    payload: {
      approvalId: res.approvalId,
      hash: res.hash,
      approver,
      seats: roster.seats.length,
      supervisor: state.supervisor,
      supervisorWake,
      ...(approvalWake !== null ? { approvalWake } : {}),
      notifyRecipient,
      ...(wakeWarning !== undefined ? { wakeWarning } : {}),
      ...(res.warnings !== undefined && res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      wakeCommand,
      note:
        'the engine already attempted the supervisor wake (see supervisorWake — the journaled outcome of ' +
        'its approval-wake mail to the recorded supervisor Dispatch, else the bound council Run / supervisor terminal; a file write ' +
        'alone is never an Orca wake, but this send was attempted). wakeCommand is the manual fallback — ' +
        'send it ONLY if the recorded ACTIVE supervisor has not resumed; historical/journaled notices are ' +
        'not fresh approvals. approvalWake is the separate notice to the initiating orchestrator. When you ' +
        'drive `council supervise --advance` yourself, your next call IS the wake',
    },
    human: [
      `approval recorded: ${res.approvalId}`,
      `  hash:   ${res.hash}`,
      `  seats:  ${roster.seats.length}   approver: ${approver}`,
      `  supervisor wake: ${supervisorWakeWord}`,
      wakeCommand !== null
        ? `  fallback (only if the active supervisor has not resumed): ${wakeCommand}`
        : `  no supervisor dispatch recorded — your next \`council supervise --advance\` is the wake`,
      `  wake recipient: ${describeNotify(notifyRecipient)}`,
      ...(wakeWarning !== undefined ? [`WARNING: ${wakeWarning}`] : []),
      ...(res.warnings ?? []).map((w) => `  warning: ${w}`),
    ].join('\n'),
  };
}

// ─── council status ──────────────────────────────────────────────────────────

async function cmdStatus(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('status', argv, { run: { type: 'string' }, notify: { type: 'string' } });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const notifyFlag = optStr(v, 'notify');
  const { store, engine } = makeEngine(runDir);
  const state = await loadRun(store);
  const st = unwrap(await engine.status());
  // Wake capture attempt — the ONLY write status may make, and only through
  // the progress capture semantics: when no recipient is persisted yet (or
  // an explicit --notify is given). Without --notify a persisted recipient
  // is never touched.
  const needsCapture = notifyFlag !== undefined || (await recipientAbsent(runDir));
  const notifyCapture = needsCapture
    ? await captureCallerRecipient({ runDir, to: notifyFlag, self: recipientSelfFor(state) })
    : null;
  // Everything below is READ-ONLY: persisted state/journal plus documented
  // read receipts (terminal show / worker-show / progress status). Status
  // never mutates the run, never rebinds the host, and never starts helpers.

  const journal = unwrap(await store.readJournal());
  const now = Date.now();
  const lastEvent = journal.length > 0 ? journal[journal.length - 1] : null;
  const activity = {
    lastEventAt: lastEvent !== null ? lastEvent.ts : null,
    ageMs: lastEvent !== null ? Math.max(0, now - Date.parse(lastEvent.ts)) : null,
    events: journal.length,
    note: 'age of the last persisted journal event — journal silence is not proof of life',
  };

  const phaseAgeMs = Math.max(0, now - Date.parse(state.phaseEnteredAt));
  const runAgeMs = Math.max(0, now - Date.parse(state.createdAt));
  const deadlineMs = phaseDeadlineMsFor(state);
  const phase = {
    status: state.status,
    enteredAt: state.phaseEnteredAt,
    ageMs: phaseAgeMs,
    deadlineMs: deadlineMs ?? null,
    graceMs: deadlineMs !== undefined ? state.config.deadlines.graceMs : null,
    overDeadline: deadlineMs !== undefined ? phaseAgeMs > deadlineMs + state.config.deadlines.graceMs : false,
    runAgeMs,
    runDeadlineMs: state.config.deadlines.runMs,
    overRunDeadline: runAgeMs > state.config.deadlines.runMs,
    note: 'deadlines are enforced on advance, not in real time',
  };

  // Recorded supervisor health: 'live' only when the handle still resolves to
  // an identifiable terminal; 'stale' only on the documented definitive code;
  // everything else is honestly 'unproven' — never guess from quiet/released.
  const supervisorHealth: Record<string, unknown> = { recorded: state.supervisor };
  if (state.supervisor === null) {
    supervisorHealth.probe = 'none';
    supervisorHealth.detail = 'no supervisor identity recorded';
  } else {
    const handle = state.supervisor.terminalHandle;
    const shown = await tryOrcaCli(['terminal', 'show', '--terminal', handle, '--json']);
    if (!shown.ok) {
      const code = firstStr(asRec(shown.error.details)?.adapterCode as string | undefined);
      supervisorHealth.probe =
        code !== undefined && isStaleTerminalCode(code) ? 'stale' : 'unproven';
      supervisorHealth.detail = shown.error.message;
    } else {
      const t = asRec(asRec(shown.value)?.terminal ?? shown.value);
      if (t === undefined || firstStr(t.handle) !== handle) {
        supervisorHealth.probe = 'unproven';
        supervisorHealth.detail = 'terminal show returned an unidentifiable record';
      } else {
        supervisorHealth.probe = 'live';
        supervisorHealth.detail = `terminal resolves (connected=${t.connected === true}, agent=${firstStr(t.agentIdentity) ?? 'unidentified'}${t.agentWait !== undefined && t.agentWait !== null ? `, waiting=${JSON.stringify(t.agentWait)}` : ''})`;
      }
    }
    if (state.supervisor.dispatchId !== null) {
      const ws = await tryOrcaCli([
        'orchestration',
        'worker-show',
        '--dispatch',
        state.supervisor.dispatchId,
        '--json',
      ]);
      if (!ws.ok) {
        supervisorHealth.dispatch = 'unproven';
        supervisorHealth.dispatchDetail = ws.error.message;
      } else {
        const rec = asRec(asRec(ws.value)?.dispatch ?? ws.value);
        if (rec === undefined) {
          supervisorHealth.dispatch = 'unproven';
          supervisorHealth.dispatchDetail = 'worker-show returned an unidentifiable record';
        } else {
          const { verdict, conflict } = dispatchVerdict(rec);
          supervisorHealth.dispatch =
            conflict !== undefined
              ? 'conflicting'
              : verdict !== undefined
                ? `ended:${verdict}`
                : isActiveWorkerRow(rec)
                  ? 'live'
                  : 'no-verdict';
        }
      }
    }
  }
  // Supervisor startup custody record (paused/start_issued visibility).
  const startup = await store.readArtifact('supervisor/startup.json');
  let startupInfo: Record<string, unknown> | null = null;
  if (startup.ok) {
    const sr = asRec(JSON.parse(startup.value));
    startupInfo = {
      status: firstStr(sr?.status) ?? 'unknown',
      taskId: firstStr(sr?.taskId) ?? null,
      terminalHandle: firstStr(sr?.terminalHandle) ?? null,
      dispatchId: firstStr(sr?.dispatchId) ?? null,
      ...(asRec(sr?.paused) !== undefined ? { paused: sr!.paused } : {}),
    };
  }

  // Precise pending actions: exact commands ONLY where the persisted record
  // makes them actionable — never suggest reconcile where it refuses, never
  // invent a request id the journal does not carry.
  const failureByAttempt = new Map<string, { seq: number; requestIds: string[] }>();
  for (const e of journal) {
    if (e.type === 'error' && e.payload?.op === 'task-create' && typeof e.payload.attemptId === 'string') {
      failureByAttempt.set(e.payload.attemptId as string, {
        seq: e.seq,
        requestIds: journaledRequestIds(e),
      });
    }
  }
  const pendingActions: { kind: string; detail: string; command?: string }[] = [];
  if (state.status === 'awaiting_approval') {
    pendingActions.push({
      kind: 'approve',
      detail: 'approve the proposed roster (exact seats/agents/config) to launch reviewers',
      command: `council approve --run ${cmdToken(runDir)} --roster <file>`,
    });
  }
  if (
    state.approvalHash === null &&
    ['independent_review', 'scribe_notes', 'discussing', 'synthesising'].includes(state.status)
  ) {
    pendingActions.push({
      kind: 'approve',
      detail: 'approval invalidated — re-approve the exact same roster to resume',
      command: `council approve --run ${cmdToken(runDir)} --roster <file>`,
    });
  }
  for (const p of state.participants) {
    for (const a of p.attempts) {
      if (a.status === 'intent_recorded') {
        const f = failureByAttempt.get(a.attemptId);
        if (f !== undefined && f.requestIds.length > 0) {
          pendingActions.push({
            kind: 'reconcile',
            detail: `${p.participantId}/${a.phase} attempt ${a.attemptId} is a persisted no-task launch intent (journaled request ${f.requestIds.join(', ')})`,
            command: `council reconcile --run ${cmdToken(runDir)} --attempt ${a.attemptId} --confirm-no-effects ${f.requestIds[0]}`,
          });
        } else {
          pendingActions.push({
            kind: 'inspect',
            detail:
              f === undefined
                ? `${p.participantId}/${a.phase} attempt ${a.attemptId} is intent_recorded but no task-create failure is journaled — inspect events.jsonl before any retry`
                : `${p.participantId}/${a.phase} attempt ${a.attemptId} is intent_recorded but its journaled failure (events.jsonl seq ${f.seq}) carries no request id — reconcile manually, never blind-retry`,
          });
        }
      } else if (a.status === 'unknown') {
        pendingActions.push({
          kind: 'observe',
          detail: `${p.participantId}/${a.phase} attempt ${a.attemptId} outcome is unknown (dispatch ${a.dispatchId ?? 'none'}, request ${a.requestId ?? 'none'}) — observe via worker-list/request-show; the engine re-checks each advance — never relaunch`,
          ...(a.requestId !== null
            ? { command: `orca orchestration request-show --request ${a.requestId} --json` }
            : {}),
        });
      } else if (
        state.status === 'cancelled' &&
        (a.status === 'dispatched' || a.status === 'working' || a.status === 'timed_out') &&
        a.dispatchId !== null
      ) {
        pendingActions.push({
          kind: 'fence',
          detail: `dispatch ${a.dispatchId} may still be running after cancel; stop was refused or unconfirmed`,
          command: `orca orchestration worker-stop --dispatch ${a.dispatchId}`,
        });
      }
    }
  }
  if (startupInfo !== null && startupInfo.status === 'start_issued') {
    pendingActions.push({
      kind: 'inspect',
      detail: `supervisor worker-start was issued but its outcome is unconfirmed (task ${startupInfo.taskId ?? 'implicit'}, terminal ${startupInfo.terminalHandle ?? '?'}) — start-supervisor refuses until reconciled`,
      command: `orca orchestration request-show --request <workerStart request id from supervisor/startup.json> --json`,
    });
  }
  if (startupInfo !== null && startupInfo.status === 'paused') {
    pendingActions.push({
      kind: 'advance',
      detail: `supervisor startup is paused (${firstStr(asRec(startupInfo.paused)?.code) ?? 'see record'}) — resolve the pause cause, then resume the recorded resources`,
      command: `council start-supervisor --run ${cmdToken(runDir)}`,
    });
  }
  if (phase.overDeadline) {
    pendingActions.push({
      kind: 'advance',
      detail: 'phase is past its deadline+grace — deadlines enforce on advance, not in real time',
      command: `council supervise --run ${cmdToken(runDir)} --advance --as-supervisor --json`,
    });
  }
  const submission = submissionWarnings(journal, state);
  for (const w of submission) {
    pendingActions.push({
      kind: 'submit',
      detail: `${w.scope === 'supervisor' ? 'supervisor' : `${w.participantId}/${w.attemptId}`} first-turn submission unconfirmed (${w.reason}; ${w.evidence}) on ${w.terminalHandle} — inspect \`orca terminal read --terminal ${w.terminalHandle} --screen --json\`; only if the input line still holds the brief, submit it once with a bare Enter (PowerShell: --text "\`r")`,
      command: w.command,
    });
  }
  if (supervisorHealth.probe === 'stale') {
    pendingActions.push({
      kind: 'replace',
      detail: `recorded supervisor terminal ${state.supervisor!.terminalHandle} is provably stale — a guarded replacement can retire it`,
      command: `council start-supervisor --run ${cmdToken(runDir)} --replace`,
    });
  }
  if (state.status === 'reported' || state.status === 'failed' || state.status === 'cancelled') {
    const open = unclosedRecordedTerminals(journal, startupInfo);
    if (open.length > 0) {
      pendingActions.push({
        kind: 'cleanup',
        detail: `${open.length} terminal(s) this run created have no close receipt (${open.join(', ')}) — idle agent sessions keep host memory until closed`,
        command: `council cleanup --run ${cmdToken(runDir)}`,
      });
    }
  }

  // Per-participant attempt detail — dispatchIds exposed so manual fencing
  // (a wedged run) never needs a raw state.json read.
  const participantDetail = state.participants.map((p) => ({
    participantId: p.participantId,
    role: p.role,
    status: p.status,
    attempts: p.attempts.map((a) => ({
      attemptId: a.attemptId,
      phase: a.phase,
      round: a.round,
      status: a.status,
      taskId: a.taskId,
      dispatchId: a.dispatchId,
      terminalHandle: a.terminalHandle,
    })),
  }));

  const progress = await readProgressStatus(runDir);
  const integrity = await verifyManagedBest(store, journal);

  const reviewers = state.participants.filter((p) => p.role === 'reviewer');
  const settled = reviewers.filter((p) => p.status === 'settled').length;
  const quorum = Math.ceil(state.config.quorumRatio * Math.max(1, reviewers.length));
  // Progress/outbox line — honest diagnostic, never zero-looking on corrupt
  // custody: 'unavailable' means the counts are placeholders, not evidence of
  // zero sends. A genuinely-new run reads 0/0 with outboxState 'ok'.
  const wakeLine =
    progress === null
      ? 'progress module unavailable — delivery/helper state unverifiable'
      : 'error' in progress
        ? `status read failed — ${progress.error}`
        : progress.outboxState === 'unavailable'
          ? `outbox UNAVAILABLE (${progress.outboxError ?? 'unreadable'}) — delivery counts are placeholders, NOT evidence of zero sends`
          : `${progress.recipient !== null ? `→ ${progress.recipient.to}` : 'no recipient captured'} · ${progress.deliveries.sent}/${progress.deliveries.total} sent${progress.deliveries.unknown > 0 ? `, ${progress.deliveries.unknown} unverified` : ''}${progress.deliveries.refused > 0 ? `, ${progress.deliveries.refused} refused` : ''}${progress.deliveries.fallback > 0 ? `, ${progress.deliveries.fallback} via fallback` : ''} · helper ${progress.helper.state}${progress.helper.lastSendOutcome !== undefined ? ` (last send ${progress.helper.lastSendOutcome})` : ''}`;
  // Persisted notify state at a glance: `run:…` | `term_…` | `none`.
  const persistedRecipient = progress !== null && !('error' in progress) ? progress.recipient : null;
  const notifyState = {
    notify: persistedRecipient?.to ?? 'none',
    fallback: persistedRecipient?.fallbackTo ?? null,
    source: persistedRecipient?.source ?? null,
    deliveries: progress !== null && !('error' in progress) ? progress.deliveries : null,
    outboxState: progress !== null && !('error' in progress) ? progress.outboxState : 'unavailable',
  };
  const wakeWarning = persistedRecipient === null ? await wakeWarningFor(runDir) : undefined;
  return {
    payload: {
      runId: state.runId,
      status: st.status,
      discussion: st.discussion,
      participants: st.participants,
      attempts: participantDetail,
      consumption: st.consumption,
      approvalHash: st.approvalHash,
      pendingDecisions: st.pendingDecisions,
      pendingActions,
      submission,
      activity,
      phase,
      supervisor: state.supervisor,
      supervisorHealth,
      supervisorStartup: startupInfo,
      quorum: {
        seats: reviewers.length,
        settled,
        required: reviewers.length === 0 ? 0 : quorum,
        met: reviewers.length > 0 && settled >= quorum,
      },
      notify:
        progress !== null
          ? progress
          : { recipient: null, note: 'progress module unavailable — delivery/helper state unverifiable' },
      notifyState,
      ...(notifyCapture !== null ? { notifyCapture } : {}),
      ...(wakeWarning !== undefined ? { wakeWarning } : {}),
      integrity,
      orcaRunId: state.orcaRunId,
      runDir,
    },
    human: [
      `run ${state.runId} — ${st.status}${st.discussion !== null ? ` (round ${st.discussion.round}, ${st.discussion.stage})` : ''}`,
      `  activity:   last journal event ${activity.lastEventAt ?? 'none'}${activity.ageMs !== null ? ` (${Math.round(activity.ageMs / 1000)}s ago)` : ''}`,
      `  phase:      ${phase.status} for ${Math.round(phase.ageMs / 1000)}s${phase.deadlineMs !== null ? ` / deadline ${Math.round((phase.deadlineMs + (phase.graceMs ?? 0)) / 1000)}s${phase.overDeadline ? ' OVER' : ''}` : ''}`,
      `  seats:      ${reviewers.length} reviewers, ${settled} settled (quorum ${quorum})`,
      `  budget:     ${st.consumption.launches}/${state.config.maxLaunches} launches, ${st.consumption.mailSent} mail`,
      `  approval:   ${st.approvalHash ?? 'none'}`,
      `  supervisor: ${state.supervisor === null ? 'none recorded' : `${state.supervisor.terminalHandle} — ${supervisorHealth.probe}${typeof supervisorHealth.dispatch === 'string' ? `, dispatch ${supervisorHealth.dispatch}` : ''}`}`,
      `  notify:     ${notifyState.notify}${notifyState.fallback !== null ? ` (fallback ${notifyState.fallback})` : ''}`,
      `  wake:       ${wakeLine}`,
      ...(wakeWarning !== undefined ? [`WARNING: ${wakeWarning}`] : []),
      ...st.participants.map(
        (p) => `  ${p.status.padEnd(10)} ${p.participantId} (${p.role})${p.activeAttempt !== null ? ` — ${p.activeAttempt}` : ''}`,
      ),
      ...st.pendingDecisions.map((d) => `  pending:  ${d}`),
      ...pendingActions.map((a) => `  action:   [${a.kind}] ${a.detail}${a.command !== undefined ? `\n            → ${a.command}` : ''}`),
    ].join('\n'),
  };
}

/**
 * Terminals this run recorded as created (journaled argv-lane terminal-create
 * receipts + the supervisor startup record) without a closed/already-gone
 * close receipt. Read-only, journal-derived.
 */
function unclosedRecordedTerminals(
  journal: readonly JournalEvent[],
  startupInfo: Record<string, unknown> | null,
): string[] {
  const recorded = new Set<string>();
  const closed = new Set<string>();
  for (const e of journal) {
    const h = e.payload?.terminalHandle;
    if (typeof h !== 'string' || h.length === 0) continue;
    if (e.type === 'task.created' && e.payload?.scope === 'terminal') recorded.add(h);
    if (e.type === 'error' && e.payload?.op === 'terminal-create') recorded.add(h);
    if (e.type === 'terminal.close' && e.payload?.stage === 'intent') closed.delete(h);
    if (e.type === 'terminal.close' && e.payload?.stage === 'receipt' && (e.payload?.outcome === 'closed' || e.payload?.outcome === 'already_gone')) {
      closed.add(h);
    }
  }
  const sup = startupInfo !== null && startupInfo.status !== 'retired' ? firstStr(startupInfo.terminalHandle) : undefined;
  if (sup !== undefined) recorded.add(sup);
  return [...recorded].filter((h) => !closed.has(h));
}

/** Supervisor custody for cleanup: only a startup record this run wrote. */
async function supervisorCleanupCustody(
  store: Store,
  state: CouncilState,
): Promise<{ terminalHandle: string; dispatchId: string | null; startupStatus: string; pausedCode?: string } | undefined> {
  const raw = await store.readArtifact(SUPERVISOR_STARTUP_ARTIFACT);
  if (!raw.ok) return undefined;
  let rec: Record<string, unknown> | undefined;
  try {
    rec = asRec(JSON.parse(raw.value));
  } catch {
    return undefined;
  }
  const handle = firstStr(rec?.terminalHandle);
  const status = firstStr(rec?.status);
  if (rec === undefined || rec.runId !== state.runId || handle === undefined || status === undefined || status === 'retired') {
    return undefined;
  }
  const pausedCode = firstStr(asRec(rec.paused)?.code);
  return {
    terminalHandle: handle,
    dispatchId: firstStr(rec.dispatchId) ?? null,
    startupStatus: status,
    ...(pausedCode !== undefined ? { pausedCode } : {}),
  };
}

// ─── council cleanup ─────────────────────────────────────────────────────────

async function cmdCleanup(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('cleanup', argv, { run: { type: 'string' } });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const { store, engine } = makeEngine(runDir);
  const state = await loadRun(store);
  if (state.status !== 'reported' && state.status !== 'failed' && state.status !== 'cancelled') {
    fail(
      'invalid_transition',
      `council cleanup only runs on a terminal run (status ${state.status}) — its terminals may still be in use; finish or \`council cancel\` the run first`,
    );
  }
  if (engine.cleanup === undefined) fail('unsupported', 'engine has no cleanup support');
  const supervisor = await supervisorCleanupCustody(store, state);
  const caller = process.env.ORCA_TERMINAL_HANDLE;
  const report = unwrap(
    await engine.cleanup({
      ...(supervisor !== undefined ? { supervisor } : {}),
      ...(caller !== undefined ? { callerHandle: caller } : {}),
    }),
  );
  const count = (o: string) => report.terminals.filter((t) => t.outcome === o).length;
  const summary = {
    closed: count('closed'),
    alreadyGone: count('already_gone'),
    skipped: count('skipped'),
    failed: count('failed'),
  };
  const lean = report.lean;
  return {
    payload: {
      runId: state.runId,
      status: report.status,
      terminals: report.terminals,
      summary,
      ...(lean !== undefined ? { lean } : {}),
      note: 'only terminals this run created and journaled are considered; nothing else is ever closed',
    },
    human: [
      `cleanup ${state.runId} (${report.status}): ${summary.closed} closed, ${summary.alreadyGone} already gone, ${summary.skipped} skipped, ${summary.failed} failed`,
      ...report.terminals.map(
        (t) => `  ${t.outcome.padEnd(12)} ${t.terminalHandle} (${t.owner}${t.participantId !== undefined ? ` ${t.participantId}` : ''})${t.reason !== undefined ? ` — ${t.reason}` : ''}${t.code !== undefined ? ` [${t.code}]` : ''}${t.retriedIntent === true ? ' (retried an unreceipted close intent)' : ''}`,
      ),
      ...(lean !== undefined
        ? [
            `  lean env: ${lean.status}`,
            ...lean.files.map((f) => `    ${f.outcome.padEnd(9)} ${f.path}${f.reason !== undefined ? ` — ${f.reason}` : ''}`),
            ...lean.warnings.map((w) => `    warning: ${w}`),
          ]
        : []),
    ].join('\n'),
  };
}

// ─── council cancel ──────────────────────────────────────────────────────────

async function cmdCancel(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('cancel', argv, {
    run: { type: 'string' },
    reason: { type: 'string' },
  });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const reason = optStr(v, 'reason') ?? 'cancelled via council CLI';

  const { store, engine } = makeEngine(runDir);
  await loadRun(store); // fail early on a missing/corrupt run
  unwrap(await engine.cancel({ reason }));

  const after = await loadRun(store);
  const confirmed: string[] = [];
  const unverifiable: string[] = [];
  for (const p of after.participants) {
    for (const a of p.attempts) {
      if (a.status === 'stopped') confirmed.push(a.attemptId);
      else if (a.status === 'dispatched' || a.status === 'working' || a.status === 'unknown') {
        unverifiable.push(`${a.attemptId} (dispatch ${a.dispatchId ?? 'none'}, status ${a.status})`);
      }
    }
  }
  // Terminal wake to the persisted recipient (dedupe collapses the engine's
  // own notify). The bounded helper self-exits on the terminal state — never
  // re-ensured from here.
  const wake = await notifyProgress(runDir, { kind: 'finished', outcome: 'cancelled' });
  return {
    payload: {
      runId: after.runId,
      status: after.status,
      reason,
      confirmedStopped: confirmed,
      unverifiable,
      ...(wake !== null ? { wake } : {}),
      note:
        unverifiable.length === 0
          ? 'every live participant confirmed stopped'
          : `${unverifiable.length} participant(s) not proven stopped — inspect them; silence never proves exit`,
    },
    human: [
      `run ${after.runId} → ${after.status} (${reason})`,
      `  confirmed stopped: ${confirmed.length === 0 ? 'none' : confirmed.join(', ')}`,
      `  unverifiable:      ${unverifiable.length === 0 ? 'none' : unverifiable.join('; ')}`,
    ].join('\n'),
  };
}

// ─── council tail ────────────────────────────────────────────────────────────

async function cmdTail(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('tail', argv, {
    run: { type: 'string' },
    lines: { type: 'string' },
  });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const linesRaw = optStr(v, 'lines');
  let lines = 20;
  if (linesRaw !== undefined) {
    lines = Number.parseInt(linesRaw, 10);
    if (!Number.isInteger(lines) || lines < 1 || lines > 1000) {
      usage('--lines must be an integer in 1..1000');
    }
  }
  const { store } = makeEngine(runDir);
  await loadRun(store); // fail early on a missing/corrupt run
  const journal = unwrap(await store.readJournal());
  const events = journal.slice(Math.max(0, journal.length - lines));
  return {
    payload: { runDir, totalEvents: journal.length, shown: events.length, events },
    human:
      events.length === 0
        ? 'journal is empty'
        : events
            .map(
              (e) =>
                `#${e.seq} ${e.ts} ${e.type}${e.phase ? ` ${e.phase}` : ''}${e.round !== undefined ? ` r${e.round}` : ''}${e.participantId ? ` ${e.participantId}` : ''}${e.payload !== undefined ? ` ${JSON.stringify(e.payload)}` : ''}`,
            )
            .join('\n'),
  };
}

// ─── council verify ──────────────────────────────────────────────────────────

async function cmdVerify(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('verify', argv, { run: { type: 'string' } });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const { store } = makeEngine(runDir);
  const state = await loadRun(store);
  // The journal is the authoritative record — read it once (read-only).
  // A corrupt journal fails closed exactly like status/advance: an
  // unrecoverable run must never report verified.
  const journal = unwrap(await store.readJournal());

  const drift = unwrap(await store.verifySourceSnapshot());
  // The launch gate blocks only on pinned-manifest changes; files merely
  // added under the target are journaled as growth, not a launch blocker —
  // verify mirrors that distinction so `verified` means what the gate means.
  const snapR = await store.readSnapshot();
  const pinned = snapR.ok ? new Set(Object.keys(snapR.value.files)) : null;
  const manifestChanged = drift.changed.filter((p) => pinned === null || pinned.has(p));
  const addedFiles = pinned === null ? [] : drift.changed.filter((p) => !pinned.has(p));
  const blockingDrift = manifestChanged.length > 0;

  const appr = await store.readApproval();
  const approval: Record<string, unknown> = { present: appr.ok };
  let bindingIntact: boolean | null = null;
  let stateHashMatch: boolean | null = null;
  let artifactsHashMatch: boolean | null = null;
  if (appr.ok) {
    const recomputed = canonicalApprovalHash(appr.value.binding);
    bindingIntact = recomputed === appr.value.record.hash;
    stateHashMatch = state.approvalHash === appr.value.record.hash;
    approval.recordHash = appr.value.record.hash;
    approval.recomputedHash = recomputed;
    approval.bindingIntact = bindingIntact;
    approval.matchesStateHash = stateHashMatch;
    approval.approver = appr.value.record.approver;
    approval.createdAt = appr.value.record.createdAt;
    // Launch-gate parity (revalidateApproval): rebuild the binding from the
    // persisted artifacts AS THEY EXIST NOW — a stored approval can be
    // internally consistent yet stale relative to the current
    // roster/proposed/state/snapshot files, which is exactly what the gate
    // invalidates before any launch.
    const [rosterR, proposedR] = await Promise.all([
      store.readApprovedRoster(),
      store.readProposedRoster(),
    ]);
    if (rosterR.ok && proposedR.ok && snapR.ok) {
      const rebuiltHash = canonicalApprovalHash(
        buildApprovalBinding(state, rosterR.value, proposedR.value, snapR.value),
      );
      artifactsHashMatch = rebuiltHash === appr.value.record.hash && rebuiltHash === state.approvalHash;
      approval.rebuiltHash = rebuiltHash;
      approval.matchesCurrentArtifacts = artifactsHashMatch;
    } else {
      artifactsHashMatch = false;
      approval.matchesCurrentArtifacts = false;
      approval.unreadableArtifacts = {
        approvedRoster: rosterR.ok ? 'ok' : rosterR.error.message,
        proposedRoster: proposedR.ok ? 'ok' : proposedR.error.message,
        snapshot: snapR.ok ? 'ok' : snapR.error.message,
      };
    }
  } else {
    approval.reason = appr.error.message;
  }
  // objective.md is a human-facing copy written once at init; the approval
  // binds state.objective. A divergent or missing file cannot corrupt the
  // hash but can mislead a human auditing the run dir — surface it.
  const objectiveMd: Record<string, unknown> = {};
  try {
    const doc = await fsp.readFile(join(resolve(runDir), STORE_PATHS.objective), 'utf8');
    objectiveMd.present = true;
    objectiveMd.matchesStateObjective = doc.trim() === state.objective;
  } catch {
    objectiveMd.present = false;
    objectiveMd.matchesStateObjective = null;
  }
  // Catalog execution fingerprint — legacy runs (pre-staff/pre-execution)
  // report "legacy"; execution-configured runs must match the shipped
  // catalog exactly or the run is drifted and launches must refuse.
  const execution = state.config.execution;
  const catalog: Record<string, unknown> = {
    shippedCatalogVersion: CATALOG_VERSION,
    shippedPolicyHash: LAUNCH_POLICY_HASH,
  };
  let catalogIntact = true;
  if (execution === undefined) {
    catalog.status = 'legacy';
    catalog.detail = 'no execution fingerprint — pre-catalog run; original semantics preserved';
  } else {
    catalogIntact =
      execution.catalogVersion === CATALOG_VERSION && execution.policyHash === LAUNCH_POLICY_HASH;
    catalog.status = catalogIntact ? 'intact' : 'drifted';
    catalog.recorded = execution;
    if (!catalogIntact) {
      catalog.detail = 'recorded fingerprint differs from the shipped catalog — refuse launches until reconciled';
    }
  }
  // An approvalHash with an unreadable/absent approval artifact fails the
  // gate exactly like a stale one; no approval bound at all is a workflow
  // state, not an integrity issue.
  const approvalGate = appr.ok
    ? bindingIntact === true && stateHashMatch !== false && artifactsHashMatch === true
    : state.approvalHash === null;
  const launchGate = !blockingDrift && catalogIntact && approvalGate;
  const warnings: string[] = [];
  if (addedFiles.length > 0) {
    warnings.push(
      `${addedFiles.length} file(s) added under the target after the snapshot — not pinned, non-blocking for launches`,
    );
  }
  if (objectiveMd.present === false) {
    warnings.push('objective.md missing — the bound objective lives in state.json; the human-facing file is gone');
  } else if (objectiveMd.matchesStateObjective === false) {
    warnings.push(
      'objective.md diverges from state.objective — approval binds the state copy; the file is stale or was edited',
    );
  }
  // Managed-artifact integrity — read-only audit via the artifacts lane,
  // BOUND to the validated journal read above (journalBinding:'bound').
  // Legacy runs report legacy/untracked honestly; the audit never rebuilds
  // indexes or mutates anything. `verified` = launch-gate parity AND a
  // clean bound audit — a policy conflict or any changed/missing/
  // index-only journal-tracked artifact can never read as verified;
  // untracked files and projection drift (journalOnly) stay warnings
  // because authoritative journal receipts, not the index, are the proof.
  const managed = await verifyManagedBest(store, journal);
  const managedBlocking =
    'unavailable' in managed
      ? 'audit unavailable'
      : managed.policy === 'conflict'
        ? 'policy conflict'
        : managed.artifacts.some((a) => a.status !== 'ok')
          ? 'journal-tracked artifacts not clean'
          : null;
  const verified = launchGate && managedBlocking === null;
  if ('unavailable' in managed) {
    warnings.push(`managed artifacts: ${managed.reason}`);
  } else {
    const bad = managed.artifacts.filter((a) => a.status !== 'ok');
    if (bad.length > 0) {
      warnings.push(
        `managed artifacts: ${bad.length} entr${bad.length === 1 ? 'y is' : 'ies are'} not clean (${bad
          .slice(0, 5)
          .map((a) => `${a.path}:${a.status}`)
          .join(', ')}${bad.length > 5 ? ', …' : ''})`,
      );
    }
    if (managed.untracked.length > 0) {
      warnings.push(
        `managed artifacts: ${managed.untracked.length} untracked path(s) present (index does not cover them)`,
      );
    }
    if (managed.journalOnly.length > 0) {
      warnings.push(
        `managed artifacts: ${managed.journalOnly.length} journaled receipt(s) missing from the index — index is a stale projection`,
      );
    }
  }
  const artifactsWord =
    artifactsHashMatch === true
      ? 'match'
      : approval.unreadableArtifacts !== undefined
        ? 'UNREADABLE'
        : 'DIVERGED';
  return {
    payload: {
      runId: state.runId,
      verified,
      launchGate,
      managedBlocking,
      managedArtifacts: managed,
      snapshot: {
        drift: drift.drift,
        changed: drift.changed,
        blockingDrift,
        manifestChanged,
        added: addedFiles,
        snapshotId: state.snapshotId,
      },
      approval,
      objectiveMd,
      catalog,
      warnings,
      note:
        'read-only check of the authoritative journal, launch-gate inputs, and managed-artifact custody — ' +
        'verified requires the launch gate (snapshot/approval/catalog — reported separately as launchGate) ' +
        'AND a clean journal-bound audit: a policy conflict or a changed/missing/index-only journaled ' +
        'artifact always reads verified:false; untracked files and stale-index projection drift stay ' +
        'warnings. A drifted manifest means the pinned snapshot is immutable: create a new run (`council ' +
        'init`) to review the changed tree; a diverged binding is invalidated at the gate and re-approval ' +
        'must reproduce the exact approved seats/config (deliberate changes mean a new run); catalog drift ' +
        'must be reconciled — all before any launch',
    },
    human: [
      `run ${state.runId}: ${verified ? 'VERIFIED' : 'INTEGRITY ISSUES'}`,
      `  snapshot ${state.snapshotId ?? 'none'}: ${
        drift.drift
          ? `DRIFT (${manifestChanged.length} pinned changed${addedFiles.length > 0 ? `, ${addedFiles.length} added non-blocking` : ''})`
          : 'clean'
      }`,
      ...manifestChanged.slice(0, 10).map((c) => `    changed: ${c}`),
      ...addedFiles.slice(0, 10).map((c) => `    added (non-blocking): ${c}`),
      ...(blockingDrift
        ? ['    recovery: pinned snapshots are immutable — create a new run (`council init`) to review the changed tree']
        : []),
      appr.ok
        ? `  approval: binding ${bindingIntact === true ? 'intact' : 'MISMATCH'}, artifacts ${artifactsWord}${stateHashMatch === false ? ', state hash differs' : ''}`
        : `  approval: none (${appr.error.message})`,
      `  objective.md: ${
        objectiveMd.present === false
          ? 'missing — bound copy is state.objective'
          : objectiveMd.matchesStateObjective === true
            ? 'matches bound objective'
            : 'DIVERGED from state.objective — human-facing file only; approval binds the state copy'
      }`,
      `  catalog: ${catalog.status}${catalog.detail !== undefined ? ` — ${catalog.detail}` : ''}`,
      `  managed:  ${
        'unavailable' in managed
          ? `untracked (${managed.reason})`
          : `${managed.policy}, index ${managed.indexStatus}${managed.journalBinding === 'unbound' ? ' (unbound — journal not supplied)' : ''} — ${managed.summary.verified}/${managed.summary.tracked} verified${managed.summary.untracked > 0 ? `, ${managed.summary.untracked} untracked` : ''}${managed.summary.legacy ? ' (legacy run)' : ''}${managedBlocking !== null ? ` — BLOCKS verified (${managedBlocking})` : ''}`
      }`,
      ...warnings.map((w) => `  warning: ${w}`),
    ].join('\n'),
  };
}

// ─── council start-supervisor ────────────────────────────────────────────────

const SUPERVISOR_COMMAND = 'devin --model swe-2-max --permission-mode dangerous';
const SUPERVISOR_STARTUP_ARTIFACT = 'supervisor/startup.json';

/**
 * Resolve the supervisor launch lane for this run. A run WITH staff resolves
 * config.staff.supervisor through the shipped catalog — the exact choice
 * (agent/model/posture/effort/profile) becomes fixed argv tokens only, with
 * the catalog's expectedAgent driving readiness. A run WITHOUT staff is a
 * legacy pre-catalog run and keeps the original pinned Devin command —
 * nothing silently defaults on a new run because init refuses staff-less
 * configs before this code path can exist.
 *
 * A stored execution fingerprint that differs from the shipped catalog
 * refuses here — before ANY host call — rather than launching under a
 * changed or drifted policy.
 */
function resolveSupervisorLane(config: CouncilConfig): {
  command: string;
  expectedAgent: string;
  choice: AgentChoice | null;
} {
  const exec = config.execution;
  if (
    exec !== undefined &&
    (exec.catalogVersion !== CATALOG_VERSION || exec.policyHash !== LAUNCH_POLICY_HASH)
  ) {
    fail(
      'config_invalid',
      `run's recorded execution fingerprint ${exec.catalogVersion}/${exec.policyHash} does not ` +
        `match the shipped catalog ${CATALOG_VERSION}/${LAUNCH_POLICY_HASH} — refusing before any host call; ` +
        `inspect the run config and reconcile catalog drift`,
      { details: { reason: 'execution_fingerprint_mismatch', recorded: exec } },
    );
  }
  if (config.staff === undefined) {
    // Legacy pre-staff run: the original pinned Devin supervisor, unchanged.
    return { command: SUPERVISOR_COMMAND, expectedAgent: 'devin', choice: null };
  }
  const resolved = resolveAgentLaunch(config.staff.supervisor);
  if (!resolved.ok) {
    throw new CliError(resolved.error);
  }
  return {
    command: buildAgentCommandText(resolved.value.command),
    expectedAgent: resolved.value.expectedAgent,
    choice: config.staff.supervisor,
  };
}

/**
 * Durable record of the supervisor startup attempt — persisted under the run
 * directory BEFORE each risky host call so a failed or paused attempt leaves
 * recoverable evidence (the live bug: task+terminal created, worker-start
 * refused, nothing recorded → a re-run silently minted duplicates). Status is
 * monotone: a record that reached 'start_issued' means a worker-start went
 * out with an unconfirmed outcome and automatic resume must stop until an
 * operator reconciles it.
 */
interface SupervisorStartup {
  schemaVersion: 1;
  runId: string;
  specSha256: string;
  /** The exact resolved supervisor identity pinned at resource creation. */
  supervisor: {
    command: string;
    expectedAgent: string;
    /** The staff choice (null on a legacy pre-staff run). */
    choice: AgentChoice | null;
  };
  /** The catalog fingerprint the record was created under (null = legacy). */
  execution: { catalogVersion: string; policyHash: string } | null;
  lane: 'task-under-caller-run' | 'implicit-run';
  boundRunId: string | null;
  taskId: string | null;
  terminalHandle: string | null;
  requestIds: Record<string, string>;
  /**
   * Custody version: NEW records carry this per-operation issue map —
   * each stage is set and persisted BEFORE its host mutation, so a crash
   * between the mark and the receipt reads "issued, outcome unproven"
   * (fail closed), while an absent stage is durable proof the mutation
   * was never issued and may be issued once on resume. Legacy records
   * have no map at all: they cannot distinguish a pre-create crash from
   * a landed resource whose receipt was lost, and stay fail-closed.
   * terminal-create is marked here as MAY-MUTATE — it does not support
   * --full, so no request id is expected on its receipt.
   */
  issued?: { taskCreate?: boolean; terminalCreate?: boolean };
  /**
   * 'retired' is a tombstone left by --replace after the old identity was
   * provably retired: the loader treats it as absent so a fresh startup can
   * proceed, while the archived original preserves the full history.
   */
  status:
    | 'intent'
    | 'task_created'
    | 'terminal_created'
    | 'paused'
    | 'start_issued'
    | 'attached'
    | 'retired';
  dispatchId?: string | null;
  paused?: { code: string; message: string; at: string };
  retiredAt?: string;
  archivedTo?: string;
  createdAt: string;
  updatedAt: string;
}

/** Filesystem-safe token for archive paths (handles/dispatch ids only). */
function archiveToken(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Classify a `terminal show` receipt: 'ready' needs an explicit connected
 * terminal carrying the expected agent identity with no pending prompt —
 * a trust/permission screen satisfies `tui-idle` but is NOT ready. Anything
 * unreadable or malformed is 'unproven' (inspect, never guess).
 */
function classifyTerminalShow(
  value: unknown,
  handle: string,
  expectedAgent: string,
): { state: 'ready' } | { state: 'not_ready' | 'unproven'; detail: string } {
  const t = asRec(asRec(value)?.terminal ?? value);
  if (t === undefined) {
    return { state: 'unproven', detail: `terminal show for ${handle} returned no terminal record` };
  }
  const reported = firstStr(t.handle);
  if (reported !== handle) {
    return { state: 'unproven', detail: `terminal show described ${reported ?? 'an unidentified terminal'}, expected ${handle}` };
  }
  if (t.connected !== true) {
    return { state: 'not_ready', detail: `terminal ${handle} is not connected` };
  }
  const identity = firstStr(t.agentIdentity);
  if (identity === undefined || identity.toLowerCase() !== expectedAgent.toLowerCase()) {
    return {
      state: 'not_ready',
      detail: `terminal ${handle} is not running a recognized ${expectedAgent} agent (agentIdentity=${JSON.stringify(identity ?? null)})`,
    };
  }
  // Readiness requires the field to be OBSERVED — a show receipt that simply
  // omits agentWait proves nothing (the documented shape carries it null).
  if (!('agentWait' in t)) {
    return {
      state: 'unproven',
      detail: `terminal show for ${handle} did not report agentWait — readiness could not be proven`,
    };
  }
  if (t.agentWait !== null) {
    return {
      state: 'not_ready',
      detail: `terminal ${handle} agent is waiting on ${JSON.stringify(t.agentWait)} — a trust/permission/menu prompt needs a decision in that terminal (never auto-accept it)`,
    };
  }
  return { state: 'ready' };
}

/** Bounded readiness probe: one documented wait, then one terminal show. */
async function proveTerminalReady(
  handle: string,
  expectedAgent: string,
  waitMs: number,
): Promise<{ state: 'ready' } | { state: 'not_ready' | 'unproven'; code: string; detail: string }> {
  const waited = await tryOrcaCli(
    ['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', String(waitMs), '--json'],
    waitMs + 15_000,
  );
  if (!waited.ok) {
    return {
      state: 'unproven',
      code: 'readiness_wait_failed',
      detail: `terminal wait did not prove ${handle} idle (${waited.error.message}) — the terminal may still be usable`,
    };
  }
  const shown = await tryOrcaCli(['terminal', 'show', '--terminal', handle, '--json']);
  if (!shown.ok) {
    return {
      state: 'unproven',
      code: 'readiness_unproven',
      detail: `terminal show for ${handle} failed (${shown.error.message}) — readiness could not be proven`,
    };
  }
  const cls = classifyTerminalShow(shown.value, handle, expectedAgent);
  if (cls.state === 'ready') return { state: 'ready' };
  return {
    state: cls.state,
    code: cls.state === 'not_ready' ? 'agent_not_ready' : 'readiness_unproven',
    detail: cls.detail,
  };
}

/**
 * Supervisor first-turn submission check — same protocol as the engine's
 * phase launches: probe only when worker-start did not observe turn start;
 * only `unsubmitted` earns one journaled bare Enter (intent → send →
 * receipt → re-check); anything unresolved is a journaled warning. Never
 * blocks or fails the launch. Returns null when no check applies.
 */
async function supervisorSubmissionCheck(
  store: Store,
  terminalHandle: string,
  dispatchId: string,
  receipt: unknown,
): Promise<Record<string, unknown> | null> {
  const turnStart = receiptTurnStart(receipt);
  if (turnStart === undefined || turnStart === 'observed') return null;
  const base = { scope: 'supervisor', terminalHandle, dispatchId };
  const journal = async (type: JournalEvent['type'], payload: Record<string, unknown>): Promise<boolean> =>
    (await store.appendJournal([{ ts: new Date().toISOString(), type, actor: 'orchestrator', payload: { ...base, ...payload } }])).ok;
  const read: SubmissionReadFn = async (args) => {
    const r = await tryOrcaCli(args, 15_000);
    return r.ok
      ? { ok: true, value: r.value }
      : { ok: false, code: firstStr(asRec(r.error.details)?.adapterCode) ?? r.error.code, message: r.error.message };
  };
  const opts = submissionProbeFromEnv();
  const probe = async (check: number): Promise<SubmissionProbeResult> => {
    const v = await runSubmissionProbe(
      () => sampleSubmissionSignals(read, terminalHandle, dispatchId),
      opts,
      (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    );
    await journal('launch.submit_check', {
      check,
      turnStart,
      state: v.state,
      evidence: v.evidence,
      samples: v.samples,
      elapsedMs: v.elapsedMs,
      ...(v.signals !== undefined ? { signals: v.signals } : {}),
    });
    return v;
  };
  const result = (state: string, evidence: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    turnStart,
    state,
    evidence,
    ...extra,
  });
  const warn = async (reason: string, v: { state: string; evidence: string }, extra: Record<string, unknown> = {}) => {
    await journal('launch.submit_unconfirmed', { reason, state: v.state, evidence: v.evidence });
    return result(v.state, v.evidence, { ...extra, warning: reason, command: manualSubmitCommand(terminalHandle) });
  };

  const first = await probe(1);
  if (first.state === 'started') return result(first.state, first.evidence, { nudged: false });
  if (first.state !== 'unsubmitted') return warn('first_check_inconclusive', first, { nudged: false });
  const prior = await store.readJournal();
  const alreadyNudged =
    !prior.ok ||
    prior.value.some(
      (e) =>
        e.type === 'launch.submit_nudge' &&
        e.payload?.stage === 'intent' &&
        e.payload?.scope === 'supervisor' &&
        e.payload?.terminalHandle === terminalHandle,
    );
  if (alreadyNudged) return warn('nudge_already_attempted', first, { nudged: false });
  const nudgeId = `sn_${crypto.randomUUID().slice(0, 12)}`;
  if (!(await journal('launch.submit_nudge', { stage: 'intent', nudgeId }))) {
    return warn('nudge_intent_unjournaled', first, { nudged: false });
  }
  const sent = await tryOrcaCli(bareEnterArgv(terminalHandle), 15_000);
  const accepted = sent.ok && asRec(asRec(sent.value)?.send)?.accepted === true;
  const outcome = accepted ? 'sent' : sent.ok ? 'unknown' : 'error';
  await journal('launch.submit_nudge', {
    stage: 'receipt',
    nudgeId,
    outcome,
    ...(sent.ok ? {} : { detail: sent.error.message.slice(0, 512) }),
  });
  const second = await probe(2);
  if (second.state !== 'started') return warn('still_unconfirmed_after_nudge', second, { nudged: true, nudgeOutcome: outcome });
  return result(second.state, second.evidence, { nudged: true, nudgeOutcome: outcome });
}

/** A first-turn submission warning still relevant to the run (status view). */
interface SubmissionWarning {
  scope: 'attempt' | 'supervisor';
  participantId?: string;
  attemptId?: string;
  terminalHandle: string;
  reason: string;
  evidence: string;
  command: string;
}

/**
 * Journal-derived submission warnings: every launch.submit_unconfirmed, and
 * every nudge intent without a receipt (a crash between intent and receipt —
 * never retried). Only warnings for still-active attempts, or the run's
 * current supervisor while the run is live and no later engine step has
 * been journaled (proof the supervisor advanced the run), are reported.
 */
function submissionWarnings(journal: readonly JournalEvent[], state: CouncilState): SubmissionWarning[] {
  const attemptStatus = new Map<string, { status: string; participantId: string }>();
  for (const p of state.participants) {
    for (const a of p.attempts) attemptStatus.set(a.attemptId, { status: a.status, participantId: p.participantId });
  }
  const live = !['reported', 'failed', 'cancelled'].includes(state.status);
  const receipted = new Set<string>();
  let lastEngineSeq = -1;
  for (const e of journal) {
    if (e.type === 'launch.submit_nudge' && e.payload?.stage === 'receipt' && typeof e.payload.nudgeId === 'string') {
      receipted.add(e.payload.nudgeId);
    }
    if (e.actor === 'engine') lastEngineSeq = Math.max(lastEngineSeq, e.seq);
  }
  const out: SubmissionWarning[] = [];
  const seen = new Set<string>();
  const add = (e: JournalEvent, reason: string, evidence: string): void => {
    const handle = firstStr(e.payload?.terminalHandle);
    if (handle === undefined) return;
    const attemptId = firstStr(e.payload?.attemptId);
    if (attemptId !== undefined) {
      const a = attemptStatus.get(attemptId);
      if (a === undefined || !['dispatched', 'working', 'unknown', 'timed_out'].includes(a.status)) return;
      const key = `${attemptId}|${reason}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ scope: 'attempt', participantId: a.participantId, attemptId, terminalHandle: handle, reason, evidence, command: manualSubmitCommand(handle) });
      return;
    }
    if (e.payload?.scope !== 'supervisor' || !live || state.supervisor?.terminalHandle !== handle || lastEngineSeq > e.seq) return;
    const key = `supervisor|${handle}|${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ scope: 'supervisor', terminalHandle: handle, reason, evidence, command: manualSubmitCommand(handle) });
  };
  for (const e of journal) {
    if (e.type === 'launch.submit_unconfirmed') {
      add(e, firstStr(e.payload?.reason) ?? 'unconfirmed', `${firstStr(e.payload?.state) ?? '?'}: ${firstStr(e.payload?.evidence) ?? '?'}`);
    } else if (
      e.type === 'launch.submit_nudge' &&
      e.payload?.stage === 'intent' &&
      typeof e.payload.nudgeId === 'string' &&
      !receipted.has(e.payload.nudgeId)
    ) {
      add(e, 'nudge_receipt_missing', 'a bare-Enter nudge intent was journaled without a receipt — it is never retried');
    }
  }
  return out;
}

/**
 * Parse a persisted supervisor startup record WITHOUT the pin check — pin
 * decides whether recorded resources may be REUSED, never whether history
 * may be read. runId/specSha corruption still fails closed: unknown evidence
 * is never overwritten. 'retired' tombstones parse like any other record.
 */
function recordFromParsed(p: Record<string, unknown>, state: CouncilState, specSha256: string): SupervisorStartup {
  return {
    schemaVersion: 1,
    runId: state.runId,
    specSha256,
    supervisor: (asRec(p.supervisor) ?? { command: '', expectedAgent: '', choice: null }) as SupervisorStartup['supervisor'],
    execution: (asRec(p.execution) ?? null) as SupervisorStartup['execution'],
    lane: p.lane === 'implicit-run' ? 'implicit-run' : 'task-under-caller-run',
    boundRunId: typeof p.boundRunId === 'string' ? p.boundRunId : null,
    taskId: typeof p.taskId === 'string' ? p.taskId : null,
    terminalHandle: typeof p.terminalHandle === 'string' ? p.terminalHandle : null,
    requestIds: (asRec(p.requestIds) ?? {}) as Record<string, string>,
    issued: asRec(p.issued) as SupervisorStartup['issued'],
    status: p.status as SupervisorStartup['status'],
    dispatchId: typeof p.dispatchId === 'string' ? p.dispatchId : null,
    paused: asRec(p.paused) as SupervisorStartup['paused'],
    retiredAt: typeof p.retiredAt === 'string' ? p.retiredAt : undefined,
    archivedTo: typeof p.archivedTo === 'string' ? p.archivedTo : undefined,
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

/** Raw record read for retirement — {raw receipt, parsed fields} or null. */
async function readStartupRecordRaw(
  store: Store,
  state: CouncilState,
  specSha256: string,
): Promise<{ raw: Record<string, unknown>; rec: SupervisorStartup } | null> {
  const text = await store.readArtifact(SUPERVISOR_STARTUP_ARTIFACT);
  if (!text.ok) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.value);
  } catch {
    fail('config_invalid', `${SUPERVISOR_STARTUP_ARTIFACT} is corrupt — inspect it manually; replacement never destroys unknown evidence`);
  }
  const p = asRec(parsed);
  if (p === undefined || p.runId !== state.runId || p.specSha256 !== specSha256) {
    fail(
      'config_invalid',
      `${SUPERVISOR_STARTUP_ARTIFACT} does not match this run/spec — inspect it manually; never replace over another startup's record`,
      { details: { record: p } },
    );
  }
  return { raw: p, rec: recordFromParsed(p, state, specSha256) };
}

/**
 * Prove the recorded supervisor identity is provably gone — BOTH halves:
 * (1) the recorded terminal is stale by the DOCUMENTED definitive code
 *     (never inferred from quietness, disconnect, 'released', 'settled', or
 *     a generic show failure), and
 * (2) every recorded attach/dispatch custody trace resolves: worker-show on
 *     each known dispatch must carry an explicit verdict, a journaled
 *     start_issued request must resolve through request-show, and only a
 *     complete scoped worker ledger may stand in for an absent answer.
 * Anything live, pending, absent-on-an-incomplete-ledger, or unreadable
 * fails here with an actionable refusal — replacement never guesses.
 */
async function proveSupervisorReplaceable(
  recorded: { terminalHandle: string; dispatchId: string | null },
  prior: SupervisorStartup | null,
): Promise<Record<string, unknown>> {
  const probes: Record<string, unknown> = {};

  // ── 1. Terminal staleness ─────────────────────────────────────────────
  const shown = await tryOrcaCli(['terminal', 'show', '--terminal', recorded.terminalHandle, '--json']);
  if (shown.ok) {
    const t = asRec(asRec(shown.value)?.terminal ?? shown.value);
    if (t !== undefined && firstStr(t.handle) === recorded.terminalHandle) {
      fail(
        'invalid_transition',
        `recorded supervisor terminal ${recorded.terminalHandle} still resolves (connected=${t.connected === true}, agent=${firstStr(t.agentIdentity) ?? 'unidentified'}) — the old supervisor may still drive this run; replacement refused. Repair or stop it in place; --replace only retires a provably stale identity`,
        { details: { probe: 'terminal_live', connected: t.connected === true } },
      );
    }
    fail(
      'launch_unknown',
      `terminal show for ${recorded.terminalHandle} returned an unidentifiable record — staleness is unproven; inspect the terminal before replacing`,
      { details: { probe: 'terminal_unidentifiable', receipt: shown.value } },
    );
  }
  const showCode = firstStr(asRec(shown.error.details)?.adapterCode as string | undefined);
  if (showCode === undefined || !isStaleTerminalCode(showCode)) {
    fail(
      'launch_unknown',
      `terminal show for ${recorded.terminalHandle} failed without a definitive staleness verdict (${showCode ?? shown.error.code}: ${shown.error.message}) — the old supervisor is not provably gone; reconcile the terminal (\`orca terminal show --terminal ${recorded.terminalHandle} --json\`) before replacing`,
      { details: { probe: 'terminal_unproven', error: shown.error } },
    );
  }
  probes.terminalShow = { state: 'stale', code: showCode };

  // ── 2. Attach-request custody (a recorded start_issued means a mutation
  // went out unconfirmed — its outcome must be resolved, never dropped) ────
  let issuedStartUnaccounted = false;
  if (prior !== null && prior.status === 'start_issued') {
    const reqId = prior.requestIds.workerStart;
    if (reqId === undefined) {
      fail(
        'launch_unknown',
        `the recorded startup is start_issued but carries no worker-start request id — attach custody is unresolvable; reconcile ${SUPERVISOR_STARTUP_ARTIFACT} manually before replacing`,
        { details: { record: prior } },
      );
    }
    const rshow = await tryOrcaCli(['orchestration', 'request-show', '--request', reqId, '--json']);
    if (!rshow.ok) {
      fail(
        'launch_unknown',
        `request-show for the recorded worker-start ${reqId} failed (${rshow.error.message}) — the original attach outcome is unproven; reconcile it (\`orca orchestration request-show --request ${reqId} --json\`) before replacing`,
        { details: { requestId: reqId } },
      );
    }
    const rstate = firstStr(asRec(rshow.value)?.state, asRec(rshow.value)?.status) ?? 'unknown';
    probes.requestShow = { requestId: reqId, state: rstate };
    if (rstate === 'pending' || rstate === 'in_progress' || rstate === 'running') {
      fail(
        'launch_unknown',
        `the recorded worker-start request ${reqId} is still pending — the original attach may still be in flight; wait for it to settle and request-show it again before replacing (never launch over an in-flight mutation)`,
        { details: { requestId: reqId, state: rstate } },
      );
    }
    if (rstate === 'completed') {
      // A completed start means a dispatch exists somewhere — pull its id
      // from the receipt if present so worker-show can settle its verdict.
      const d = firstStr(
        asRec(rshow.value)?.dispatchId,
        asRec(asRec(rshow.value)?.dispatch)?.id,
        asRec(asRec(rshow.value)?.request)?.dispatchId,
      );
      if (d !== undefined) {
        if (prior.dispatchId === null || prior.dispatchId === undefined) {
          prior.dispatchId = d;
        }
      } else {
        issuedStartUnaccounted = true;
      }
    }
    // 'absent' proves nothing either way — if the record names no dispatch
    // and no request id landed, the scoped ledger below must show absence.
    // 'failed'/'refused' is a definitive no-land.
    if (rstate === 'absent' || rstate === 'unknown') {
      issuedStartUnaccounted = true;
    }
  }

  // ── 3. Dispatch custody — worker-show every known dispatch ────────────
  const dispatchIds = new Set<string>();
  if (recorded.dispatchId !== null) dispatchIds.add(recorded.dispatchId);
  if (prior?.dispatchId !== null && prior?.dispatchId !== undefined) dispatchIds.add(prior.dispatchId);
  const dispatchProbes: Record<string, unknown> = {};
  for (const d of dispatchIds) {
    const ws = await tryOrcaCli(['orchestration', 'worker-show', '--dispatch', d, '--json']);
    if (!ws.ok) {
      dispatchProbes[d] = { state: 'unproven', error: ws.error.message };
      continue; // a ledger read may still prove absence below
    }
    const rec = asRec(asRec(ws.value)?.dispatch ?? ws.value);
    if (rec === undefined) {
      dispatchProbes[d] = { state: 'unproven', detail: 'worker-show returned an unidentifiable record' };
      continue;
    }
    const { verdict, conflict } = dispatchVerdict(rec);
    if (conflict !== undefined) {
      fail(
        'launch_unknown',
        `worker-show for dispatch ${d} reports conflicting outcome/state (${conflict.outcome} vs ${conflict.state}) — custody is unproven; reconcile the host ledger before replacing`,
        { details: { dispatchId: d, record: rec } },
      );
    }
    if (verdict !== undefined) {
      dispatchProbes[d] = { state: 'ended', verdict };
      continue;
    }
    if (isActiveWorkerRow(rec)) {
      fail(
        'invalid_transition',
        `dispatch ${d} is still live (state=${JSON.stringify(rec.state ?? rec.outcome ?? 'active')}) — the old supervisor may still be running; stop it or reconcile before replacing`,
        { details: { dispatchId: d, record: rec } },
      );
    }
    dispatchProbes[d] = { state: 'no_verdict', outcome: rec.outcome ?? rec.state ?? null };
  }
  probes.workerShow = dispatchProbes;
  const unprovenDispatches = Object.entries(dispatchProbes)
    .filter(([, v]) => (v as Record<string, unknown>).state !== 'ended')
    .map(([d]) => d);

  // ── 4. Ledger coverage — only a COMPLETE worker-list scoped to the
  // recorded bound Run can prove absence; a paged or unscoped ledger cannot.
  if (unprovenDispatches.length > 0 || issuedStartUnaccounted) {
    const scope = prior?.boundRunId ?? null;
    if (scope === null) {
      fail(
        'launch_unknown',
        `${unprovenDispatches.length > 0 ? `dispatch(es) ${unprovenDispatches.join(', ')} are unproven` : 'the recorded worker-start outcome is unaccounted'} and the startup record has no bound Run to scope a worker ledger — custody is unresolved; inspect \`orca orchestration worker-show --dispatch <id> --json\` / \`worker-list\` manually before replacing`,
        { details: { unprovenDispatches, requestId: prior?.requestIds.workerStart ?? null } },
      );
    }
    const listed = await tryOrcaCli([
      'orchestration',
      'worker-list',
      '--run',
      scope,
      '--full',
      '--limit',
      '100',
      '--json',
    ]);
    if (!listed.ok) {
      fail(
        'launch_unknown',
        `worker-list for ${scope} failed (${listed.error.message}) — dispatch custody is unproven; reconcile the ledger before replacing`,
        { details: { scope } },
      );
    }
    const rows = custodyLedgerRows(listed.value, scope, 100);
    const identities = new Set<string>([...dispatchIds, ...unprovenDispatches]);
    if (prior?.terminalHandle !== null && prior?.terminalHandle !== undefined) identities.add(prior.terminalHandle);
    if (prior?.taskId !== null && prior?.taskId !== undefined) identities.add(prior.taskId);
    identities.add(recorded.terminalHandle);
    // Terminal identity is normalized across flat `terminal`, `terminalHandle`
    // and nested `terminal.handle` (adapter audit F3) — a row whose claimed
    // identity is unreadable/contradictory cannot prove where it is parked.
    const matched: Record<string, unknown>[] = [];
    const unplaced: Record<string, unknown>[] = [];
    for (const w of rows) {
      const termIds = workerRowTerminalIdentities(w);
      const flat = [w.dispatchId, w.id, w.taskId].some(
        (x): x is string => typeof x === 'string' && identities.has(x),
      );
      if (flat || termIds.identities.some((id) => identities.has(id))) matched.push(w);
      else if (termIds.unproven !== undefined) unplaced.push(w);
    }
    for (const w of matched) {
      const { verdict, conflict } = dispatchVerdict(w);
      if (conflict !== undefined) {
        fail(
          'launch_unknown',
          `a worker ledger row on the retiring supervisor's resources reports conflicting outcome/state (${conflict.outcome} vs ${conflict.state}) — custody is unproven; reconcile the ledger before replacing`,
          { details: { row: w } },
        );
      }
      if (verdict === undefined) {
        if (isActiveWorkerRow(w)) {
          fail(
            'invalid_transition',
            `a live dispatch (${firstStr(w.dispatchId) ?? firstStr(w.id) ?? 'unidentified'}) still claims the retiring supervisor's resources — custody is unresolved; reconcile it before replacing`,
            { details: { row: w } },
          );
        }
        fail(
          'launch_unknown',
          `a worker ledger row on the retiring supervisor's resources carries no decisive verdict (${JSON.stringify(w.outcome ?? w.state ?? 'none')}) — released/settled rows do not prove safe custody; reconcile the row before replacing`,
          { details: { row: w } },
        );
      }
    }
    // A verdict-less row with an unreadable/contradictory terminal identity
    // cannot prove it does not own the retiring supervisor's resources —
    // custody fails closed (adapter terminalIsFree convention).
    const unplacedVerdictless = unplaced.find((w) => dispatchVerdict(w).verdict === undefined);
    if (unplacedVerdictless !== undefined) {
      fail(
        'launch_unknown',
        `a worker ledger row claims an ${workerRowTerminalIdentities(unplacedVerdictless).unproven} terminal identity and carries no decisive verdict — it cannot be ruled out as the retiring supervisor's owner; reconcile the row before replacing`,
        { details: { row: unplacedVerdictless } },
      );
    }
    for (const d of unprovenDispatches) {
      const accounted = matched.some((w) => firstStr(w.dispatchId) === d || firstStr(w.id) === d);
      if (!accounted) {
        // Absent on a complete scoped ledger → the dispatch never existed or
        // is fully reaped; combined with the stale terminal this resolves it.
        dispatchProbes[d] = { state: 'absent_on_complete_ledger', scope };
      }
    }
    if (issuedStartUnaccounted) {
      fail(
        'launch_unknown',
        `the recorded worker-start request ${prior!.requestIds.workerStart} resolved to '${(probes.requestShow as Record<string, unknown>).state}' but no dispatch accounts for it ${Object.keys(dispatchProbes).length > 0 ? `and ${Object.keys(dispatchProbes).join(', ')} is ${unprovenDispatches.length > 0 ? 'absent on the ledger' : 'settled'}` : ''} — the ledger cannot prove whether the attach landed; reconcile \`worker-list --run ${scope}\` manually before replacing`,
        { details: { requestId: prior!.requestIds.workerStart, matchedRows: matched.length } },
      );
    }
    probes.workerList = { scope, matched: matched.length, resolvedAbsences: unprovenDispatches };
  } else {
    probes.workerList = { skipped: 'all known dispatches carry verdicts' };
  }
  return probes;
}

/**
 * Journal-first retirement of the recorded supervisor (clm_0037). The
 * durable `supervisor.retired` event — carrying the evidence and the full
 * original record — is journaled BEFORE state is cleared, so a crash at any
 * later seam replays idempotently: the event marks the decision as durable,
 * the archive write is deterministic, and the tombstone + state clear repeat
 * harmlessly. Never called unless the recorded identity is provably stale
 * and its custody is resolved (proveSupervisorReplaceable fails loudly).
 */
async function retireSupervisorUnderLock(
  store: Store,
  st: { ok: true; value: CouncilState },
  runDir: string,
  specSha256: string,
): Promise<{ retired: string; archivePath: string | null; probes: Record<string, unknown> }> {
  const state = st.value;
  const recorded = state.supervisor;
  if (recorded === null) {
    fail('invalid_transition', 'no supervisor is recorded — nothing to retire');
  }
  const journal = unwrap(await store.readJournal());
  const priorEvent = [...journal].reverse().find(
    (e) =>
      e.type === 'supervisor.retired' &&
      e.payload?.terminalHandle === recorded.terminalHandle &&
      (e.payload?.dispatchId ?? null) === recorded.dispatchId,
  );

  const raw = await readStartupRecordRaw(store, state, specSha256);
  const now = new Date().toISOString();

  let probes: Record<string, unknown>;
  if (priorEvent === undefined) {
    // The durable decision is journaled FIRST — before any archive/tombstone
    // mutation — so an interrupted retirement replays from evidence, never
    // silently forgets the old identity, and never double-launches.
    probes = await proveSupervisorReplaceable(recorded, raw?.rec ?? null);
    unwrap(
      await store.appendJournal([
        {
          ts: now,
          type: 'supervisor.retired',
          actor: 'orchestrator',
          payload: {
            terminalHandle: recorded.terminalHandle,
            dispatchId: recorded.dispatchId,
            reason: 'explicit --replace',
            probes,
            record: raw?.raw ?? null,
          },
        },
      ]),
    );
  } else {
    probes = (asRec(priorEvent.payload)?.probes ?? {}) as Record<string, unknown>;
  }

  // Archive the original startup/identity history — the receipt survives
  // under supervisor/retired/ even after the tombstone replaces startup.json.
  // Records whose recorded terminal is still live (a resumable paused/early
  // record on a DIFFERENT handle than the stale supervisor) stay in place:
  // the resume path can still reuse them honestly.
  let archivePath: string | null = null;
  const retiredAt = now;
  if (raw !== null && raw.rec.status !== 'retired') {
    const rec = raw.rec;
    // attached/start_issued records and records on the retiring terminal are
    // always archived. A resumable record pointing at a DIFFERENT terminal
    // is archived only when that terminal is also provably stale — a live
    // (or unproven) one stays for the normal resume/readiness path, which
    // pauses honestly rather than guessing.
    let archive = true;
    if (
      rec.status !== 'attached' &&
      rec.status !== 'start_issued' &&
      rec.terminalHandle !== null &&
      rec.terminalHandle !== recorded.terminalHandle
    ) {
      const shown = await tryOrcaCli(['terminal', 'show', '--terminal', rec.terminalHandle, '--json']);
      const code = shown.ok
        ? undefined
        : firstStr(asRec(shown.error.details)?.adapterCode as string | undefined);
      archive = !shown.ok && code !== undefined && isStaleTerminalCode(code);
    }
    if (archive) {
      archivePath = `supervisor/retired/startup-${archiveToken(rec.dispatchId ?? recorded.dispatchId ?? recorded.terminalHandle)}.json`;
      unwrap(
        await store.writeArtifact(
          archivePath,
          JSON.stringify(
            {
              schemaVersion: 1,
              kind: 'supervisor-startup-record',
              retiredAt,
              identity: recorded,
              record: raw.raw,
              probes,
            },
            null,
            2,
          ) + '\n',
        ),
      );
      const tombstone: SupervisorStartup = {
        ...rec,
        status: 'retired',
        retiredAt,
        archivedTo: archivePath,
        updatedAt: retiredAt,
      };
      unwrap(
        await store.writeArtifact(
          SUPERVISOR_STARTUP_ARTIFACT,
          JSON.stringify(tombstone, null, 2) + '\n',
        ),
      );
    }
  } else if (raw === null) {
    // No startup record at all (a self-recorded supervisor) — still preserve
    // the retired identity + evidence as an archive for audit.
    archivePath = `supervisor/retired/identity-${archiveToken(recorded.terminalHandle)}.json`;
    unwrap(
      await store.writeArtifact(
        archivePath,
        JSON.stringify(
          {
            schemaVersion: 1,
            kind: 'supervisor-identity',
            retiredAt,
            identity: recorded,
            record: null,
            probes,
          },
          null,
          2,
        ) + '\n',
      ),
    );
  }

  // Clear the recorded identity LAST — after the journal event and archive —
  // so a crash can never leave an uncleared supervisor with forgotten history.
  state.supervisor = null;
  unwrap(await store.saveState(state));
  return { retired: recorded.terminalHandle, archivePath, probes };
}

async function cmdStartSupervisor(argv: readonly string[]): Promise<{ payload: Record<string, unknown>; human: string }> {
  const v = parseFlags('start-supervisor', argv, {
    run: { type: 'string' },
    'wait-ms': { type: 'string' },
    replace: { type: 'boolean' },
    notify: { type: 'string' },
  });
  const runDir = reqStr(v, 'run', '--run <runDir>');
  const waitMsRaw = optStr(v, 'wait-ms');
  const replace = v.replace === true;
  const notifyFlag = optStr(v, 'notify');
  let waitMs = 60_000;
  if (waitMsRaw !== undefined) {
    waitMs = Number.parseInt(waitMsRaw, 10);
    if (!Number.isInteger(waitMs) || waitMs < 1_000 || waitMs > 600_000) {
      usage('--wait-ms must be an integer in 1000..600000');
    }
  }

  const { store } = makeEngine(runDir);
  const specPath = join(runDir, 'prompts', 'supervisor.md');
  if (!existsSync(specPath)) {
    fail('io_error', `supervisor spec missing: ${specPath} — run \`council init\` first`, {
      details: { reason: 'missing_supervisor_spec' },
    });
  }

  // The whole startup runs under the run lock: the resource evidence record
  // and the supervisor write are one serialized transaction, so a re-run —
  // or a concurrent invocation — sees the persisted evidence and can never
  // mint a second task/terminal or displace a recorded supervisor.
  const txn = await store.withLock(
    async (): Promise<Result<{ payload: Record<string, unknown>; human: string }>> => {
      try {
        return { ok: true, value: await startSupervisorUnderLock(store, runDir, specPath, waitMs, { replace, notify: notifyFlag }) };
      } catch (e) {
        if (e instanceof CliError) return { ok: false, error: e.error };
        return {
          ok: false,
          error: err('io_error', `start-supervisor failed unexpectedly: ${e instanceof Error ? e.message : String(e)}`),
        };
      }
    },
  );
  return unwrap(txn);
}

async function startSupervisorUnderLock(
  store: Store,
  runDir: string,
  specPath: string,
  waitMs: number,
  opts: { replace: boolean; notify: string | undefined },
): Promise<{ payload: Record<string, unknown>; human: string }> {
  const st = await store.loadState();
  if (!st.ok) {
    if (st.error.code === 'io_error') {
      fail('io_error', `run directory unreadable or not initialized: ${store.runDir}`, {
        details: st.error.details,
      });
    }
    throw new CliError(st.error);
  }
  const state = st.value;

  // A recorded supervisor is durable identity — never overwritten silently,
  // and a plain (non---replace) invocation refuses BEFORE any host call.
  if (state.supervisor !== null && !opts.replace) {
    fail(
      'invalid_transition',
      `this run already records a supervisor (terminal ${state.supervisor.terminalHandle}, dispatch ${state.supervisor.dispatchId ?? 'unknown'}) — a second supervisor is never launched. If it is dead and its identity is provably stale, retire it explicitly: \`council start-supervisor --run ${cmdToken(runDir)} --replace\``,
      { details: { recordedSupervisor: state.supervisor } },
    );
  }

  // Resolve the supervisor lane BEFORE any host call: staff runs go through
  // the shipped catalog (a recorded fingerprint mismatch refuses here, never
  // launching under drifted policy); staff-less legacy runs keep the pin.
  const lane = resolveSupervisorLane(state.config);

  const specSha256 = createHash('sha256').update(await fsp.readFile(specPath)).digest('hex');
  const fromArgs =
    process.env.ORCA_TERMINAL_HANDLE !== undefined ? ['--from', process.env.ORCA_TERMINAL_HANDLE] : [];

  const writeRec = async (rec: SupervisorStartup): Promise<void> => {
    unwrap(
      await store.writeArtifact(
        SUPERVISOR_STARTUP_ARTIFACT,
        JSON.stringify(rec, null, 2) + '\n',
      ),
    );
  };

  // Set by the wake capture below, before any pause can be reported.
  let notifyRecipient: NotifyCapture = { captured: false, reason: 'capture not attempted' };
  let wakeWarning: string | undefined;

  /**
   * Paused outcome: durable evidence + actionable recovery, never a throw.
   * `status` defaults to 'paused' (auto-resumable); an unconfirmed
   * worker-start persists 'start_issued' instead so the next run refuses
   * until an operator reconciles it.
   */
  const pause = async (
    rec: SupervisorStartup,
    code: string,
    message: string,
    recovery: string,
    status: SupervisorStartup['status'] = 'paused',
  ): Promise<{ payload: Record<string, unknown>; human: string }> => {
    rec.status = status;
    rec.paused = { code, message, at: new Date().toISOString() };
    rec.updatedAt = new Date().toISOString();
    await writeRec(rec);
    unwrap(
      await store.appendJournal([
        {
          ts: new Date().toISOString(),
          type: 'error',
          actor: 'orchestrator',
          payload: {
            op: 'supervisor-start',
            code,
            message,
            taskId: rec.taskId,
            terminalHandle: rec.terminalHandle,
            requestIds: rec.requestIds,
          },
        },
      ]),
    );
    const payload = {
      outcome: 'paused',
      supervisorStarted: false,
      needsAttention: true,
      runId: state.runId,
      runDir,
      lane: rec.lane,
      taskId: rec.taskId,
      terminalHandle: rec.terminalHandle,
      boundRunId: rec.boundRunId,
      reason: { code, message },
      startupRecord: SUPERVISOR_STARTUP_ARTIFACT,
      recovery,
      requestIds: rec.requestIds,
      notifyRecipient,
      ...(wakeWarning !== undefined ? { wakeWarning } : {}),
    };
    return {
      payload,
      human: [
        `SUPERVISOR NOT STARTED — paused (${code})`,
        `  ${message}`,
        `  task:     ${rec.taskId ?? 'none yet'}`,
        `  terminal: ${rec.terminalHandle ?? 'none yet'}`,
        `  evidence: ${SUPERVISOR_STARTUP_ARTIFACT}`,
        `  ${recovery}`,
        ...(wakeWarning !== undefined ? [`WARNING: ${wakeWarning}`] : []),
      ].join('\n'),
    };
  };

  // The caller's bound Run decides the lane — preserved, never rebound.
  const current = await tryOrcaCli(['orchestration', 'run-current', ...fromArgs, '--json']);
  const boundRunId = current.ok ? extractRunId(current.value) : null;

  // ── Wake recipient: capture BEFORE any binding mutation — and never
  // re-capture an implicit child target on replacement (first durable wins;
  // explicit --notify overrides). ─────────────────────────────────────────
  notifyRecipient = await captureRecipientBest({
    runDir,
    to: opts.notify,
    callerHandle: process.env.ORCA_TERMINAL_HANDLE,
    callerRunId: boundRunId !== null && boundRunId !== state.orcaRunId ? boundRunId : undefined,
    self: recipientSelfFor(state),
  });
  wakeWarning = await wakeWarningFor(runDir);

  // ── Recorded supervisor gate (--replace only) ─────────────────────────
  // --replace is the only door out of a recorded identity, and only after
  // the old identity is provably stale AND its attach/dispatch custody is
  // resolved (retireSupervisorUnderLock fails loudly otherwise).
  let replacedFrom: { retired: string; archivePath: string | null } | null = null;
  if (state.supervisor !== null) {
    const retired = await retireSupervisorUnderLock(store, st, runDir, specSha256);
    replacedFrom = { retired: retired.retired, archivePath: retired.archivePath };
  } else if (opts.replace) {
    const journal = unwrap(await store.readJournal());
    if (!journal.some((e) => e.type === 'supervisor.retired')) {
      fail(
        'invalid_transition',
        `no supervisor is recorded and no retirement is journaled — nothing to replace; use plain \`council start-supervisor --run ${cmdToken(runDir)}\``,
        { details: { reason: 'nothing_recorded' } },
      );
    }
    // A retirement is already durable (a prior --replace reached the journal
    // then crashed) — the tombstoned record loads as absent below.
  }

  // ── Load a prior startup record, if any ─────────────────────────────────
  let rec: SupervisorStartup | null = null;
  const priorText = await store.readArtifact(SUPERVISOR_STARTUP_ARTIFACT);
  if (priorText.ok) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(priorText.value);
    } catch {
      fail('config_invalid', `${SUPERVISOR_STARTUP_ARTIFACT} is corrupt — inspect it manually before retrying`);
    }
    const p = asRec(parsed);
    if (
      p === undefined ||
      p.runId !== state.runId ||
      p.specSha256 !== specSha256
    ) {
      fail(
        'config_invalid',
        `${SUPERVISOR_STARTUP_ARTIFACT} does not match this run/spec — inspect it manually; never overwrite another startup's record`,
        { details: { record: p } },
      );
    }
    if (p.status !== 'retired') {
    // The pinned supervisor identity must still resolve to the same command —
    // a changed staff choice, catalog fingerprint, or a pre-pin record must
    // never silently reuse resources created for a different supervisor.
    const pinned = asRec(p.supervisor);
    const pinnedExec = asRec(p.execution);
    if (
      pinned === undefined ||
      pinned.command !== lane.command ||
      pinned.expectedAgent !== lane.expectedAgent ||
      (pinnedExec === undefined
        ? lane.choice !== null || state.config.execution !== undefined
        : pinnedExec.catalogVersion !== state.config.execution?.catalogVersion ||
          pinnedExec.policyHash !== state.config.execution?.policyHash)
    ) {
      fail(
        'config_invalid',
        `${SUPERVISOR_STARTUP_ARTIFACT} pins supervisor ${JSON.stringify(pinned?.command ?? '(unpinned)')} but the ` +
          `config now resolves ${JSON.stringify(lane.command)} — the staff choice or catalog fingerprint changed; ` +
          `inspect the record and reconcile manually rather than reusing another supervisor's resources`,
        { details: { record: p, resolved: lane } },
      );
    }
    rec = recordFromParsed(p, state, specSha256);
    if (rec.status === 'attached') {
      fail(
        'invalid_transition',
        `${SUPERVISOR_STARTUP_ARTIFACT} records an attached supervisor (dispatch ${rec.dispatchId ?? 'unknown'}) but state records none — inspect; if the attached terminal is provably stale, \`council start-supervisor --run ${cmdToken(runDir)} --replace\` retires it with custody proof`,
        { details: { record: rec } },
      );
    }
    if (rec.status === 'start_issued') {
      fail(
        'launch_unknown',
        `a supervisor worker-start was already issued (task ${rec.taskId ?? 'implicit'}, terminal ${rec.terminalHandle ?? '?'}, request ${rec.requestIds.workerStart ?? 'unknown'}) with unconfirmed outcome — reconcile via \`request-show\`/\`worker-list\`; do not relaunch. If the terminal is provably stale and the request resolves, \`--replace\` retires it`,
        { details: { record: rec } },
      );
    }
    // The lane's Run context must still match what the record was built
    // on — binding is checked BEFORE any resumed mutation could reuse
    // resources recorded for a different Run.
    const recordedBound = rec.boundRunId;
    if (recordedBound !== boundRunId) {
      return pause(
        rec,
        'binding_changed',
        `the caller's bound Run changed since supervisor resources were recorded (was ${recordedBound ?? 'unbound'}, now ${boundRunId ?? 'unbound'})`,
        `rebind to ${recordedBound ?? 'the recorded Run'} or reconcile the recorded task/terminal manually — the record is preserved`,
      );
    }
    // Issue-stage custody: only a record carrying the `issued` map (v2)
    // can prove a stage was never issued — an absent stage resumes by
    // issuing it once below. A stage recorded as issued with no identity,
    // or a legacy record with no map at all, cannot tell a pre-create
    // crash from a landed resource whose receipt was lost → fail closed
    // with manual recovery, never create over unknown custody.
    if (rec.lane === 'task-under-caller-run' && rec.taskId === null && (rec.issued === undefined || rec.issued.taskCreate === true)) {
      fail(
        'launch_unknown',
        `${SUPERVISOR_STARTUP_ARTIFACT} ${
          rec.issued === undefined
            ? 'is a legacy record that carries no task id — it cannot prove task-create was never issued; a landed Task with a lost receipt is indistinguishable'
            : 'records task-create as issued but carries no task id — the mutation may have landed'
        }; inspect the record and \`orca orchestration task-list --run ${rec.boundRunId ?? '<run>'} --full --json\` before any retry`,
        { details: { record: rec } },
      );
    }
    if (rec.terminalHandle === null && (rec.issued === undefined || rec.issued.terminalCreate === true)) {
      fail(
        'launch_unknown',
        `${SUPERVISOR_STARTUP_ARTIFACT} ${
          rec.issued === undefined
            ? 'is a legacy record that carries no terminal handle — it cannot prove terminal-create was never issued; a landed terminal with a lost receipt is indistinguishable'
            : 'records terminal-create as issued but carries no handle — the mutation may have landed'
        }; inspect the record and the worktree before any retry`,
        { details: { record: rec } },
      );
    }
    // A v2 record reaching here has every missing resource durably proven
    // not-issued — it falls through to the shared issue blocks below,
    // reusing the recorded Task and creating only the missing resource.
    }
  }

  // ── Resource creation: a fresh record writes the full intent first;
  // v2 resumes share the issue blocks below — each stage's `issued`
  // marker persists BEFORE the host call so a crash between mark and
  // receipt reads "issued, outcome unproven" (fail closed on the next
  // run) instead of being misread as never-issued. ──────────────────────
  const fresh = rec === null;
  let taskReceipt: unknown = null;
  let termReceipt: unknown = null;
  let startReceipt: unknown = null;

  if (fresh) {
    rec = {
      schemaVersion: 1,
      runId: state.runId,
      specSha256,
      supervisor: {
        command: lane.command,
        expectedAgent: lane.expectedAgent,
        choice: lane.choice,
      },
      execution: state.config.execution ?? null,
      lane: boundRunId !== null ? 'task-under-caller-run' : 'implicit-run',
      boundRunId,
      taskId: null,
      terminalHandle: null,
      requestIds: {},
      issued: {},
      status: 'intent',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await writeRec(rec); // intent first: even a task-create refusal leaves evidence
  }
  const rec2 = rec!; // rec is non-null on every path below

  if (rec2.lane === 'task-under-caller-run' && rec2.taskId === null) {
    rec2.issued!.taskCreate = true;
    rec2.updatedAt = new Date().toISOString();
    await writeRec(rec2);
    // Task for the supervisor under the CALLER's binding (not the council
    // run). --full keeps the Orca-issued request id visible for evidence.
    let taskEnv: { value: unknown; envelope: OrcaEnvelope };
    try {
      taskEnv = await orcaCliEnv([
        'orchestration',
        'task-create',
        '--spec-file',
        specPath,
        `--task-title=Council supervisor ${state.runId}`,
        ...fromArgs,
        '--json',
        '--full',
      ]);
    } catch (e) {
      // Persist any request id the host already issued before surfacing —
      // evidence must survive the error.
      if (e instanceof CliError) {
        const rid = firstStr(asRec(e.error.details)?.requestId as string | undefined);
        if (rid !== undefined) {
          rec2.requestIds.taskCreate = rid;
          rec2.updatedAt = new Date().toISOString();
          await writeRec(rec2);
        }
      }
      throw e;
    }
    taskReceipt = taskEnv.value;
    const tr = taskReceipt as Record<string, unknown> | undefined;
    const tid =
      (tr?.task as Record<string, unknown> | undefined)?.id ??
      (tr?.id as string | undefined) ??
      (tr?.taskId as string | undefined);
    const reqId = extractRequestId(taskEnv.envelope);
    if (reqId !== undefined) rec2.requestIds.taskCreate = reqId;
    if (typeof tid !== 'string' || tid.length === 0) {
      // No id means the outcome is unproven — record evidence, then report
      // paused rather than lose the task receipt.
      return pause(
        rec2,
        'missing_task_id',
        'task-create returned no task id — the receipt is recorded; reconcile it before retrying',
        `inspect ${SUPERVISOR_STARTUP_ARTIFACT} and \`orca orchestration task-list --run ${boundRunId} --full --json\`, then re-run this command`,
      );
    }
    rec2.taskId = tid;
    rec2.status = 'task_created';
    rec2.updatedAt = new Date().toISOString();
    await writeRec(rec2);
  }

  if (rec2.terminalHandle === null) {
    rec2.issued!.terminalCreate = true;
    rec2.updatedAt = new Date().toISOString();
    await writeRec(rec2);
    let termEnv: { value: unknown; envelope: OrcaEnvelope };
    try {
      termEnv = await orcaCliEnv([
        'terminal',
        'create',
        '--worktree',
        'active',
        '--title=council-supervisor',
        `--command=${lane.command}`,
        '--json',
      ]);
    } catch (e) {
      if (e instanceof CliError) {
        const rid = firstStr(asRec(e.error.details)?.requestId as string | undefined);
        if (rid !== undefined) {
          rec2.requestIds.terminalCreate = rid;
          rec2.updatedAt = new Date().toISOString();
          await writeRec(rec2);
        }
      }
      throw e;
    }
    termReceipt = termEnv.value;
    const tm = termReceipt as Record<string, unknown> | undefined;
    const handle =
      (tm?.terminal as Record<string, unknown> | undefined)?.handle ??
      (tm?.handle as string | undefined);
    const termReqId = extractRequestId(termEnv.envelope);
    if (termReqId !== undefined) rec2.requestIds.terminalCreate = termReqId;
    if (typeof handle !== 'string' || handle.length === 0) {
      return pause(
        rec2,
        'missing_terminal_handle',
        'terminal create returned no handle — the receipt is recorded; inspect the worktree before retrying',
        `inspect ${SUPERVISOR_STARTUP_ARTIFACT}, then re-run this command once the terminal state is understood`,
      );
    }
    rec2.terminalHandle = handle;
    rec2.status = 'terminal_created';
    rec2.updatedAt = new Date().toISOString();
    await writeRec(rec2);
  }

  // ── Readiness: one bounded wait + one documented show — never auto-accept ─
  const ready = await proveTerminalReady(rec2.terminalHandle!, lane.expectedAgent, waitMs);
  if (ready.state !== 'ready') {
    return pause(
      rec2,
      ready.code,
      ready.detail,
      `resolve the terminal state in ${rec2.terminalHandle} yourself (never auto-accept trust/permission menus), then re-run \`council start-supervisor --run ${cmdToken(runDir)}\` — the recorded task/terminal are reused, never duplicated`,
    );
  }

  // ── Custody: on a resume, prove no unsettled dispatch already owns the
  // terminal before issuing worker-start (bound lane only — the implicit
  // lane has no Run to scope the read, and the monotone record already
  // proves we never issued a start there). ─────────────────────────────────
  if (!fresh && rec2.lane === 'task-under-caller-run') {
    const listed = await tryOrcaCli([
      'orchestration',
      'worker-list',
      '--run',
      rec2.boundRunId!,
      '--json',
    ]);
    if (!listed.ok) {
      return pause(
        rec2,
        'custody_unproven',
        `could not read the worker ledger for ${rec2.boundRunId} (${listed.error.message}) — terminal custody is unproven`,
        'retry once the ledger is readable, or inspect the terminal manually — do not force a second start',
      );
    }
    // Strict ledger read: a missing/malformed workers array, any
    // unidentifiable row, or a paged ledger is custody_unproven — never an
    // empty list that silently frees the terminal.
    const ledger = workerLedgerRows(listed.value, { runId: rec2.boundRunId! });
    if (!ledger.ok) {
      return pause(
        rec2,
        'custody_unproven',
        `worker-list for ${rec2.boundRunId} — ${ledger.message}`,
        'retry once the ledger is complete, or inspect the terminal manually — do not force a second start',
      );
    }
    if (ledger.nextCursor !== undefined) {
      return pause(
        rec2,
        'custody_unproven',
        `worker-list for ${rec2.boundRunId} is paginated — the ledger is incomplete`,
        'retry once the ledger is complete, or inspect the terminal manually — do not force a second start',
      );
    }
    const workers = ledger.rows;
    // Only an explicit decisive verdict frees a row. Generic physical markers
    // ('released', 'settled', 'done') without a verdict are NOT proof of
    // safe reuse — custody stays unproven, never guessed. Terminal identity
    // is normalized across flat/nested spellings; a row whose claimed
    // identity is unreadable or contradictory cannot prove where it is
    // parked, so a verdict-less one also blocks custody (adapter
    // terminalIsFree convention).
    const mine: Record<string, unknown>[] = [];
    const unplaced: Record<string, unknown>[] = [];
    for (const w of workers) {
      const ids = workerRowTerminalIdentities(w);
      if (ids.identities.includes(rec2.terminalHandle!)) mine.push(w);
      else if (ids.unproven !== undefined) unplaced.push(w);
    }
    const owner = mine.find((w) => dispatchVerdict(w).verdict === undefined && isActiveWorkerRow(w));
    if (owner !== undefined) {
      return pause(
        rec2,
        'terminal_owned',
        `a dispatch (${firstStr(owner.dispatchId) ?? 'unidentified'}) already owns terminal ${rec2.terminalHandle} — the previous start may have landed after all`,
        `inspect \`orca orchestration worker-list --run ${rec2.boundRunId} --json\` and ${SUPERVISOR_STARTUP_ARTIFACT}; if the supervisor is live, record it — never issue a second start`,
      );
    }
    const ambiguous =
      mine.find((w) => dispatchVerdict(w).verdict === undefined) ??
      unplaced.find((w) => dispatchVerdict(w).verdict === undefined);
    if (ambiguous !== undefined) {
      const ids = workerRowTerminalIdentities(ambiguous);
      return pause(
        rec2,
        'custody_unproven',
        (ids.unproven !== undefined
          ? `a ledger row claims a ${ids.unproven} terminal identity — its placement cannot be proven and `
          : `a ledger row on terminal ${rec2.terminalHandle} `) +
          `it carries no explicit verdict (${JSON.stringify(ambiguous.outcome ?? ambiguous.state ?? 'none')}) — safe reuse is unproven`,
        `inspect \`orca orchestration worker-list --run ${rec2.boundRunId} --json\` — do not start until the row carries an explicit verdict`,
      );
    }
  }

  // ── Attach the Task — persist start_issued BEFORE the mutation so a crash
  // at this seam can never be misread as "no start was attempted". Only a
  // definitive no-effects refusal downgrades it back to resumable 'paused'. ─
  rec2.status = 'start_issued';
  rec2.updatedAt = new Date().toISOString();
  await writeRec(rec2);
  const startRes = await tryOrcaCliEnv(
    rec2.taskId !== null
      ? [
          'orchestration',
          'worker-start',
          '--task',
          rec2.taskId,
          '--terminal',
          rec2.terminalHandle!,
          '--worktree',
          'current',
          ...fromArgs,
          '--json',
          '--full',
        ]
      : [
          'orchestration',
          'worker-start',
          '--spec-file',
          specPath,
          `--task-title=Council supervisor ${state.runId}`,
          '--terminal',
          rec2.terminalHandle!,
          '--worktree',
          'current',
          ...fromArgs,
          '--json',
          '--full',
        ],
  );
  if (!startRes.ok) {
    const wsReqId = firstStr(asRec(startRes.error.details)?.requestId as string | undefined);
    if (wsReqId !== undefined) rec2.requestIds.workerStart = wsReqId;
    // A definitive refusal ("Nothing changed") is resumable after the cause is
    // fixed; anything else may have landed — the record goes start_issued and
    // the next run REFUSES until an operator reconciles it.
    const definitive = /nothing changed/i.test(startRes.error.message);
    if (definitive) {
      return pause(
        rec2,
        'start_refused',
        `worker-start was definitively refused (${startRes.error.message}) — nothing landed`,
        `fix the cause (e.g. terminal readiness — the record keeps task ${rec2.taskId ?? 'implicit'} and terminal ${rec2.terminalHandle}), then re-run this command`,
      );
    }
    return pause(
      rec2,
      'start_uncertain',
      `worker-start outcome could not be confirmed (${startRes.error.message}) — the mutation may have landed`,
      `reconcile first: \`request-show\` the request id, inspect \`worker-list\`, or read ${SUPERVISOR_STARTUP_ARTIFACT} — re-running this command now refuses rather than risk a second dispatch`,
      'start_issued',
    );
  }
  startReceipt = startRes.value.value;
  const startReqId = extractRequestId(startRes.value.envelope);
  if (startReqId !== undefined) rec2.requestIds.workerStart = startReqId;
  if (rec2.taskId === null) {
    const sr = startReceipt as Record<string, unknown> | undefined;
    rec2.taskId =
      ((sr?.task as Record<string, unknown> | undefined)?.id as string | undefined) ??
      (sr?.taskId as string | undefined) ??
      ((sr?.id as string | undefined) ?? null);
  }
  const { dispatchId } = extractDispatchInfo(startReceipt);
  if (dispatchId === undefined) {
    // Attached per the receipt but no dispatch id — unproven, block like an
    // uncertain start: evidence is complete enough to reconcile.
    return pause(
      rec2,
      'missing_dispatch_id',
      'worker-start returned no dispatch id — the terminal is live; reconcile before any retry',
      `inspect ${SUPERVISOR_STARTUP_ARTIFACT} and \`orca orchestration worker-list --run ${rec2.boundRunId ?? '<run>'} --json\` — do not re-run blindly`,
      'start_issued',
    );
  }

  // ── Persist the durable supervisor identity + close the record ──────────
  st.value.supervisor = { terminalHandle: rec2.terminalHandle!, dispatchId };
  unwrap(await store.saveState(st.value));
  rec2.status = 'attached';
  rec2.dispatchId = dispatchId;
  delete rec2.paused;
  rec2.updatedAt = new Date().toISOString();
  await writeRec(rec2);
  unwrap(
    await store.appendJournal([
      {
        ts: new Date().toISOString(),
        type: 'worker.started',
        actor: 'orchestrator',
        payload: {
          scope: 'supervisor',
          taskId: rec2.taskId,
          dispatchId,
          terminalHandle: rec2.terminalHandle,
          requestIds: rec2.requestIds,
          resumed: !fresh,
        },
      },
    ]),
  );

  let submission: Record<string, unknown> | null;
  try {
    submission = await supervisorSubmissionCheck(store, rec2.terminalHandle!, dispatchId, startReceipt);
  } catch (e) {
    const evidence = `check_error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 256);
    await store.appendJournal([{
      ts: new Date().toISOString(),
      type: 'launch.submit_unconfirmed',
      actor: 'orchestrator',
      payload: { scope: 'supervisor', terminalHandle: rec2.terminalHandle, dispatchId, reason: 'check_error', state: 'inconclusive', evidence },
    }]);
    submission = { state: 'inconclusive', evidence, warning: 'check_error', command: manualSubmitCommand(rec2.terminalHandle!) };
  }

  // The launched supervisor is the run's progress helper host — ensure the
  // bounded helper + report where stage wakes land. Both are best-effort.
  const helper = await ensureProgressHelper(runDir);

  return {
    payload: {
      outcome: 'launched',
      supervisorStarted: true,
      runId: state.runId,
      runDir,
      taskId: rec2.taskId,
      terminalHandle: rec2.terminalHandle,
      dispatchId,
      command: rec2.supervisor.command,
      callerRun: rec2.boundRunId,
      lane:
        rec2.lane === 'task-under-caller-run'
          ? 'task-under-caller-run'
          : 'implicit-run (worker-start --spec-file — no bound Run on the caller)',
      startupRecord: SUPERVISOR_STARTUP_ARTIFACT,
      requestIds: rec2.requestIds,
      resumed: !fresh,
      replacedFrom,
      notifyRecipient,
      ...(wakeWarning !== undefined ? { wakeWarning } : {}),
      ...(helper !== null ? { helper } : {}),
      ...(submission !== null ? { submission } : {}),
      receipts: { taskCreate: taskReceipt, terminalCreate: termReceipt, workerStart: startReceipt },
      note: 'supervisor launched — it will drive `council supervise --advance --as-supervisor` on each wake',
    },
    human: [
      `supervisor launched for ${state.runId}${fresh ? '' : ' (resumed recorded resources)'}${replacedFrom !== null ? ` — replaced ${replacedFrom.retired}` : ''}`,
      `  task:     ${rec2.taskId ?? 'created implicitly by worker-start (id not in receipt)'}`,
      `  terminal: ${rec2.terminalHandle} (${rec2.supervisor.command})`,
      `  dispatch: ${dispatchId}`,
      `  caller Run: ${rec2.boundRunId ?? 'none — implicit Run created/joined by worker-start'}`,
      `  wake recipient: ${describeNotify(notifyRecipient)}`,
      ...(wakeWarning !== undefined ? [`WARNING: ${wakeWarning}`] : []),
      ...(submission !== null
        ? [
            `  submit:   ${String(submission.state)} (${String(submission.evidence)})${submission.nudged === true ? ' after one bare Enter' : ''}` +
              (typeof submission.warning === 'string'
                ? ` — UNCONFIRMED (${submission.warning}); inspect the terminal and, only if the brief still sits in its input line: ${String(submission.command)}`
                : ''),
          ]
        : []),
    ].join('\n'),
  };
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

const COMMANDS: Record<
  string,
  (argv: readonly string[]) => Promise<{ payload: Record<string, unknown>; human: string }>
> = {
  init: cmdInit,
  doctor: cmdDoctor,
  catalog: cmdCatalog,
  supervise: cmdSupervise,
  reconcile: cmdReconcile,
  approve: cmdApprove,
  status: cmdStatus,
  cancel: cmdCancel,
  cleanup: cmdCleanup,
  tail: cmdTail,
  verify: cmdVerify,
  'start-supervisor': cmdStartSupervisor,
};

const HELP = `council — Multiagent Council CLI (docs/USAGE.md)

usage: council <command> [flags] [--json]

commands:
  init      --objective <file> --target <path> --config <file> [--notify <target>]
            create <target>/.council/runs/<crun_id>/ (COUNCIL_HOME relocates),
            snapshot the target, write the supervisor spec; the config must
            carry an explicit complete staff {organiser,scribe,supervisor}
            of catalog AgentChoices — nothing defaults silently.
            Wake recipient: --notify, else the caller's bound Orca Run
            (run-current), else ORCA_TERMINAL_HANDLE; the second-best address
            is kept as a fallback. No recipient → top-level wakeWarning
  catalog                       list supported agent lanes, postures/selectors
                                and local binary presence (read-only; presence
                                never implies auth/approval/free usage)
  start-supervisor --run <runDir> [--wait-ms N] [--notify <target>] [--replace]
            launch the dedicated supervisor worker using the run's
            staff.supervisor catalog lane (legacy runs keep the Devin pin).
            --notify overrides the wake recipient (first durable target wins;
            a recorded one is preserved otherwise).
            --replace: retire a recorded supervisor ONLY when its terminal is
            provably stale (documented terminal-show staleness code — never
            guessed from quiet/released) AND its dispatch/attach custody
            resolves via worker-show/request-show/worker-list receipts; the
            retirement is journaled (supervisor.retired) and the original
            record archived under supervisor/retired/ BEFORE any new launch.
            Any live/pending/unknown custody refuses with actionable steps.
  supervise --run <runDir> --advance [--as-supervisor]
            one bounded, idempotent engine step; prints {state, action, note}.
            --as-supervisor is the dedicated supervisor's own mode: it binds
            this terminal to the persisted child Run (run-use) when a restart
            orphaned the binding — never used for manual driving
  reconcile --run <runDir> --attempt <attemptId> --confirm-no-effects <requestId> [--as-supervisor]
            resolve a persisted no-task launch intent: adopt the unique host
            task carrying this attempt's spec, or create exactly one task
            after a confirmed no-effect refusal; refuses on any ambiguity
  approve   --run <runDir> --roster <file> [--note <text>] [--notify <target>]
            record the hash-bound roster approval (does not wake the supervisor)
  status    --run <runDir> [--notify <target>]
                                    phase age/deadline, last persisted activity,
                                    per-seat health + dispatch ids, budgets,
                                    quorum, supervisor probe (live/stale/
                                    unproven — never guessed), exact pending
                                    actions when actionable, wake recipient +
                                    helper state (notifyState), managed-artifact
                                    integrity; captures a wake recipient only
                                    when none is persisted (or --notify)
  tail      --run <runDir> [--lines N]   last N journal events (read-only)
  verify    --run <runDir>          snapshot drift + approval binding +
                                    catalog fingerprint + managed-artifact
                                    integrity (legacy runs report legacy/
                                    untracked, never a false verified)
  cancel    --run <runDir> [--reason <text>]   guarded stop of live workers
  cleanup   --run <runDir>          terminal runs only: release-then-close the
                                    terminals this run created and journaled
                                    (participants + supervisor) whose dispatch
                                    is settled/fenced/never issued; reports
                                    closed / already gone / skipped / failed
  doctor    [--config <file> | --run <runDir>]
            host check (node/orca) + informational catalog-lane presence and
            host-memory headroom estimate; with a selection, only the chosen
            staff's binaries gate readiness and the memory item warns when
            the council's peak retained sessions may not fit

all commands accept --json for machine-readable output.

examples:
  council init --objective objective.md --target . --config council.json
  council start-supervisor --run .council/runs/crun_abc --wait-ms 60000
  council supervise --run .council/runs/crun_abc --advance --as-supervisor
  council status --run .council/runs/crun_abc --json
  council approve --run .council/runs/crun_abc --roster approved.json --note "seats as proposed"
  council start-supervisor --run .council/runs/crun_abc --replace   # provably-stale supervisor only
  council reconcile --run .council/runs/crun_abc --attempt att_rev-1_independent_review_r0_0 --confirm-no-effects <requestId>
  council verify --run .council/runs/crun_abc --json
`;

async function main(argv: readonly string[]): Promise<number> {
  const command = argv[0];
  const json = argv.includes('--json');
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return command === undefined ? EXIT_USAGE : 0;
  }
  const handler = COMMANDS[command];
  if (handler === undefined) {
    return emitError(
      err('unsupported', `unknown command ${JSON.stringify(command)}`, {
        details: { commands: Object.keys(COMMANDS) },
      }),
      json,
    );
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  try {
    const { payload, human } = await handler(argv.slice(1));
    emit(payload, json, human);
    return 0;
  } catch (e) {
    if (e instanceof CliError) return emitError(e.error, json);
    return emitError(
      err('io_error', `unexpected failure: ${e instanceof Error ? e.message : String(e)}`),
      json,
    );
  }
}

const invokedDirectly = (() => {
  const a = process.argv[1];
  if (a === undefined) return false;
  // Node realpaths import.meta.url but keeps argv[1] as typed — a textual
  // resolve() comparison silently no-ops whenever the invoked path crosses
  // a symlink/junction (macOS /var→/private/var, linked checkouts).
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(a) === realpathSync(self);
  } catch {
    try {
      return resolve(a) === resolve(self);
    } catch {
      return false;
    }
  }
})();

if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2));
}

export { main };

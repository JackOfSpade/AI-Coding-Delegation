import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { PAGE_PAYLOAD, splitRelevantPath } from '../budget-sizing.mjs';
import { readRegularFile } from '../regular-file.mjs';
import { REPORT_TARGET_CHARS, REQUEST_OUTPUT_TOKEN_CAP } from '../output-cap.mjs';
import { DEFAULT_OUTPUT_CAP, DEFAULT_READ_CAP, INCREMENTAL_WRITE_BYTES, INCREMENTAL_WRITE_LINES } from './tools.mjs';

export const WORKER_REPORT_SIZE_RULE = `Each response, reasoning included, is limited to about ${REQUEST_OUTPUT_TOKEN_CAP} output tokens, and a longer response is cut off and lost. Write the report directly in the finish call; do not draft it first in prose or in long reasoning. Keep it compact, at most about ${REPORT_TARGET_CHARS} characters; when judging or listing many items, give one short line per item, most important first.`;
const MAX_CONVENTIONS_BYTES = 128 * 1024;
const MAX_RELEVANT_PATHS = 50;
// An entry as the prompt lists it: a ":START-END" suffix, with or without the
// annotation annotateRelevantPaths appends.
const RANGE_ENTRY = /:\d{1,7}-\d{1,7}(?: \(read_file offset |$)/;
// Report mode only: reads are retained, but older output can still be elided.
export const WORKER_REPORT_ELISION_RULE =
  'Older tool output can be replaced by an elision marker. Keep short running notes (claim, file, line) in your assistant text beside tool calls, and re-read a file only if a marker shows its output was elided.';
// Standing instruction added to every worker brief (write and report): weak
// tests that pass for the wrong reason are the commonest quality miss.
export const WORKER_TEST_QUALITY_RULE = 'Assertions must be falsifiable; no substring checks that match unrelated text.';
// Field evidence: a lessons job used 151 turns against 59 recommended and its
// second continuation ran out of turns while only tests remained; large write
// jobs stopped on the turn cap after polishing finished code.
export const WORKER_COMPLETION_ORDER_RULE =
  'Order of work: first the required behavior, then the tests the task asks for, and only then optional polish (renames, restyling, comments, refactors the task did not request). Never polish while required tests are still unwritten. When only verification remains (edits and tests are written, and the server verifier or the primary will run the checks), call finish rather than reviewing, re-reading or re-running; name any check you could not run in finish.concerns.';
export const WORKER_ASSERTION_PRESERVATION_RULE =
  'Never edit, remove, weaken, or invert an existing assertion solely to make your change pass. Preserve its original behavioral intent; if it conflicts with the requested change, leave the assertion unchanged and report the conflict in finish.concerns. An exception requires the primary to explicitly identify the incorrect assertion and specify its intended correction; a passing check alone is never authorization.';
export const WORKER_VERIFIER_INTERPRETER_RULE =
  'Interpreter access: verifierInterpreter grants read and exec, never write, only to the server verifier and applyThenVerify. It does not grant the worker run_command access to that interpreter or virtualenv; worker shells may lack dependencies available to the verifier. If a real dependency is unavailable, report the missing dependency and blocked command in finish.concerns.';
export const WORKER_GENERATOR_DEPENDENCY_RULE =
  'Never stub, fake, mock, or replace an import or dependency to run a generator whose output will be integrated. Generated files must come from the real dependencies. If a required dependency is missing, leave the generator unrun and report the missing dependency and blocked generator in finish.concerns so the primary can run it with the real environment. List only checks actually run in finish.testsRun; a passing server verifier does not validate output produced with fake dependencies.';
export const WORKER_SCRATCH_CLEANUP_RULE =
  'Scratch files: anything you create in an owned path is integrated with your changes. Keep throwaway scripts and helper files out of the repository where you can, delete the ones you create as soon as they have served their purpose rather than at the end, and list any you could not delete in finish.concerns.';
// A provider output cap cuts a response off mid tool call, and the cut call
// never runs. One large write_file is the usual cause, and the same call
// fails the same way when retried, so large files are built in parts.
export const WORKER_INCREMENTAL_WRITE_RULE = `File size per call: never put more than about ${INCREMENTAL_WRITE_LINES} lines or ${INCREMENTAL_WRITE_BYTES / 1024} KB of file content in one tool call. Build a larger file incrementally: write_file a small first part (for example a skeleton or the first section), then add each next part with write_file append true, one part per tool call. A response cut off by the output cap runs none of its tool calls, so an oversized write is lost and must be redone.`;
// Keep the terminal protocol after repository conventions too: a normal
// assistant summary ends an Anthropic turn, but does not complete an Offload job.
export const WORKER_COMPLETION_RULE =
  'Completion protocol: After the requested edits or analysis and necessary checks are complete, invoke the finish tool as the only tool call in your next response. Do not end with a Markdown summary, completion prose, or a printed example of a finish call. Put the short summary in finish.summary and detailed findings in finish.report. If a check is blocked or unavailable, state that honestly in finish.concerns and list only checks actually run in finish.testsRun; blocked checks do not prevent calling finish when your in-scope work is ready. The server runs any configured verifier after finish. A normal end-of-turn or provider stop without this tool call is a protocol failure, even when every edit is correct; an empty response is the same failure. A failed tool call never ends the job: correct it, send it as a smaller call, or call finish and name the change you could not make in finish.concerns.';
// A finish that shares its response with another call is rejected unrun (the loop allows one correction).
const FINISH_ALONE_RULE =
  'Use finish only after every other needed tool result has returned. Its response must contain exactly one tool call: finish. Pairing finish with any other tool rejects the entire response, including its writes. Parallel tool calls are fine for reads and searches, but never add finish to a parallel batch: a response with finish beside grep, read_file or any other call is rejected unrun. Send finish ALONE, in a response of its own. Keep summary to 1-2 short sentences (at most 1500 characters); put detailed findings in report, not summary. concerns and testsRun are arrays of strings, even for one item. A minimal valid final call is finish({"summary":"Implemented the requested changes."}). Completion prose without a finish call does not finish the job.';

// The reviewer reads this packet instead of re-deriving your work; the server
// checks that every quote exists where cited and that coverage is complete.
const reviewPacketRule = (reportMode, criteriaCount) =>
  `Review packet: your finish call must include reviewPacket. requirements: one entry per ${
    criteriaCount
      ? `acceptance criterion number (1-${criteriaCount})`
      : 'job (criterion 0 = the task, since there are no numbered criteria)'
  }, each {criterion, status done|partial|not_done, evidence}. claims: your key findings, each {claim, path, startLine, endLine, quote} with a verbatim quote and the exact 1-based line range from a file you read${
    reportMode ? ' (staged inputs under .offload-report-inputs/ are citable)' : ''
  }; the server rejects a quote that is not within the cited lines. uncertain: what you are unsure of or did not check, so the reviewer looks there (use [] only if nothing). decisions: judgment calls with alternatives and reasons.${
    reportMode
      ? ''
      : ' changedFiles: every file you changed, each {path, why}, and no file you did not change. node_modules, the read-only dependency link Offload provides, is never a changed file and must never appear in changedFiles.'
  } A failed packet check is returned to you for correction.`;

export async function repoConventions(repoPath, maxChars = 12_000) {
  if (typeof repoPath !== 'string' || !repoPath) return '';
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) throw new TypeError('maxChars must be a non-negative integer');
  let root;
  try {
    root = await realpath(repoPath);
  } catch {
    return '';
  }
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    try {
      const candidate = path.join(root, name);
      // Do not turn a repository-controlled symlink into a host-file read:
      // readRegularFile rejects a symlink, a non-regular or oversized file, and
      // a file that changes while it is read.
      const canonical = await realpath(candidate);
      if (!canonical.startsWith(`${root}${path.sep}`)) continue;
      const bytes = await readRegularFile(candidate, MAX_CONVENTIONS_BYTES);
      if (bytes.includes(0)) continue;
      let content;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        continue;
      }
      return `Repository conventions (${name}):\n${content.slice(0, maxChars)}`;
    } catch {
      /* absent, unreadable, or unsafe is normal */
    }
  }
  return '';
}

/**
 * Turn "path:START-END" entries into a read_file starting offset. read_file is
 * byte-addressed, so a bare line range would still make the worker scan from
 * byte zero. Anything the tools refuse (denied, missing, binary, past the end)
 * keeps its raw spelling, and no file content is read into the prompt.
 */
export async function annotateRelevantPaths(tools, entries = []) {
  const annotated = [];
  for (const [index, entry] of (entries ?? []).entries()) {
    const split = typeof entry === 'string' && index < MAX_RELEVANT_PATHS ? splitRelevantPath(entry) : {};
    if (!split.range || typeof tools?.lineByteWindow !== 'function') {
      annotated.push(entry);
      continue;
    }
    try {
      const window = await tools.lineByteWindow({ path: split.path, startLine: split.range.start, endLine: split.range.end });
      if (!window) throw new Error('range is not addressable');
      const reads = Math.max(1, Math.ceil(window.bytes / PAGE_PAYLOAD));
      annotated.push(
        `${entry} (read_file offset ${window.offset}, about ${reads} read${reads === 1 ? '' : 's'}; read outside the range only if needed)`,
      );
    } catch {
      annotated.push(entry);
    }
  }
  return annotated;
}

export async function buildSystemPrompt({
  repoPath,
  ownedPaths,
  extraWritable = [],
  relevantPaths = [],
  allowNetwork = false,
  allowCommand = true,
  acceptanceCriteria = [],
  mode = 'write',
  inputManifest = [],
  conventions,
  remainingTurns,
  // Deliberately a boolean rather than the command itself: testCommand can
  // contain caller-private values, and the worker does not need its text. The
  // manager runs the focused verifier after a successful finish.
  serverVerifierConfigured = false,
  // Opt-in: number the criteria and require finish.reviewPacket.
  reviewPacket = false,
} = {}) {
  const writable = [...(ownedPaths ?? []), ...(extraWritable ?? [])].filter((value) => typeof value === 'string');
  const relevant = (relevantPaths ?? []).filter((value) => typeof value === 'string' && value.length <= 1280).slice(0, MAX_RELEVANT_PATHS);
  const inputs = Array.isArray(inputManifest)
    ? inputManifest
        .filter((input) => input && typeof input.path === 'string' && Number.isSafeInteger(input.bytes) && input.bytes >= 0)
        .slice(0, 32)
    : [];
  const reportMode = mode === 'report';
  // This is deliberately advisory rather than a second budget authority: the
  // loop enforces its own turn cap.  Only state an actual finite allowance so
  // an omitted or legacy value cannot turn into misleading worker guidance.
  const finiteRemainingTurns = Number.isSafeInteger(remainingTurns) && remainingTurns > 0 ? remainingTurns : undefined;
  const rules = [
    reportMode
      ? 'You are a read-only analysis worker. Inspect the local repository and return a concise structured report.'
      : 'You are a coding worker. Use tools to inspect and change the local repository.',
    reportMode
      ? 'Do not edit or write any repository file. The supplied external inputs are private read-only copies.'
      : `You may write only: ${writable.join(', ') || '(none)'}.`,
    `Network access is ${allowNetwork ? 'permitted for this job only when necessary' : 'not permitted for this job'}. Never commit, push, switch branches, reset, stash, clean, or access secrets.`,
    allowCommand
      ? serverVerifierConfigured
        ? 'Read files before editing them. Keep changes focused. A focused server verifier is already configured and runs after finish; do not spend turns rediscovering or rerunning it. Use run_command only for narrow, quick checks: one test file or a --test-name-pattern, never the whole suite or the full testCommand, because the server runs the testCommand itself after finish and a long command can stall until its timeout. When the in-scope implementation is ready, make a separate final response containing only finish.'
        : 'Read files before editing them. Keep changes focused. Run relevant tests when possible, one narrow file or test at a time; do not run a long full suite.'
      : 'Read files before editing them. Keep changes focused. Shell commands are unavailable for this job; report tests that you could not run.',
    `read_file's limit is a byte count of at most ${DEFAULT_READ_CAP} per call (omit it for that default); a call returns at most about ${DEFAULT_OUTPUT_CAP} characters, so page through a large file by continuing at the exact offset N printed after [truncated; next offset N]. ${reportMode ? 'Set lineNumbers:true on every read_file call; its 1-based prefixes are exact source lines for citations.' : ''}`,
    WORKER_TEST_QUALITY_RULE,
    reportMode ? '' : WORKER_COMPLETION_ORDER_RULE,
    WORKER_ASSERTION_PRESERVATION_RULE,
    WORKER_VERIFIER_INTERPRETER_RULE,
    WORKER_GENERATOR_DEPENDENCY_RULE,
    reportMode ? WORKER_REPORT_ELISION_RULE : WORKER_SCRATCH_CLEANUP_RULE,
    reportMode
      ? 'Read every declared literal file in Relevant starting paths before finishing; globs may be expanded with glob and relevant line ranges count as that file. If a declared file is irrelevant or cannot be read, explain that in concerns.'
      : '',
    reportMode ? '' : WORKER_INCREMENTAL_WRITE_RULE,
    !reportMode && finiteRemainingTurns
      ? `You have ${finiteRemainingTurns} model turn${finiteRemainingTurns === 1 ? '' : 's'} available. Batch independent reads and lists, then after their required reads make an allowed tool call immediately. Do not emit source code, a plan, progress update, or other narrative outside tool calls; put source only in write_file.content. Prefer read_file, list_dir, glob, and grep for ordinary inspection. When read_file returns [truncated; next offset N], continue that file with exactly offset N. ${allowCommand ? (serverVerifierConfigured ? 'The configured focused verifier runs server-side after finish, so reserve one final response containing only finish rather than rerunning or searching for tests. ' : 'Reserve run_command for focused build, test, or diagnostic work after changes. ') : ''}Prefer writing complete final file content with write_file over a write-then-edit sequence, within the per-call size rule; build a larger file with write_file append parts instead. If several new files are needed, write one complete file per tool-call response, then continue with the next file. edit_file needs one read of the file first; after your own edit_file or write_file you may edit it again without re-reading, and independent edits belong in one response as several edit_file calls (they apply in order). Read it again only after a command changed it or an edit reports old_string not found. Reserve time for the configured verifier and the mandatory single finish call.`
      : '',
    reviewPacket === true ? reviewPacketRule(reportMode, acceptanceCriteria.length) : '',
    reportMode
      ? `You must call finish with a concise summary and your findings in its report field (hard maximum 256000 characters), plus concerns and testsRun. ${WORKER_REPORT_SIZE_RULE} ${FINISH_ALONE_RULE}`
      : `You must call finish with a concise summary, concerns, and testsRun when the task is complete. Check every owned path against the task. If the server flags untouched paths, complete the missing work or confirm each in finish.untouchedPaths with {path, reason} explaining why it needs no edit. ${FINISH_ALONE_RULE}`,
  ];
  const local = conventions ?? (await repoConventions(repoPath));
  // `task` intentionally stays out of the system message.  It is sent once
  // as the user brief by AgentLoop, preserving a stable cacheable prefix.
  return [
    rules.join('\n'),
    relevant.length
      ? `Relevant starting paths:\n${relevant.map((x) => `- ${x}`).join('\n')}${
          relevant.some((x) => RANGE_ENTRY.test(x))
            ? '\nEntries suffixed :START-END are caller-selected line ranges. read_file is byte-addressed: where an offset is shown, start there instead of scanning from offset 0.'
            : ''
        }`
      : '',
    inputs.length
      ? `Read-only external inputs copied into this private worktree:\n${inputs.map((input) => `- ${input.path} (${input.bytes} bytes)`).join('\n')}`
      : '',
    acceptanceCriteria.length
      ? `Acceptance criteria:\n${acceptanceCriteria.map((x, i) => (reviewPacket === true ? `${i + 1}. ${x}` : `- ${x}`)).join('\n')}`
      : '',
    local,
    WORKER_COMPLETION_RULE,
  ]
    .filter(Boolean)
    .join('\n\n');
}

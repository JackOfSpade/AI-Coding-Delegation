/**
 * Test files that read a source file as text (`fs.readFileSync` of an owned
 * path, say). Such an assertion goes red when a job edits the source, but a
 * testCommand that names other suites never runs it. The scan is static and
 * literal: paths built from parts and directory walks are not followed.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { gitBinary } from './git-binary.mjs';
import { matchesAny } from './glob.mjs';
import { isTestPath } from './test-assertion-audit.mjs';

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|py)$/i;
const READ_CALL = /\b(?:readFile(?:Sync)?|read\w*Source|read_text|read|open)\s*\(/;
const PATH_LITERAL = /(['"`])([\w@.\-/]{1,300}\.\w{1,8})\1/g;
// A literal that is a module specifier loads the file; it does not read its text.
const IMPORT_BEFORE = /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*$/;
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_SUITES = 100;
const MAX_READS = 20;
const SHOWN = 40;

const listFiles = (repoPath) =>
  execFileSync(gitBinary(), ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: repoPath,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
  })
    .split('\0')
    .filter(Boolean)
    .slice(0, MAX_FILES);

/** The test files a testCommand names, by path, bare file name, directory or glob. */
function namedByCommand(testCommand, testFiles) {
  const words = String(testCommand ?? '')
    .split(/[\s;&|()]+/)
    .map((word) => word.replace(/^["']|["']$/g, '').replace(/^\.\//, ''))
    .filter((word) => word && !word.startsWith('-'));
  const named = new Set();
  for (const file of testFiles)
    if (
      words.some(
        (word) =>
          word === file ||
          word === posix.basename(file) ||
          file.startsWith(`${word.replace(/\/+$/, '')}/`) ||
          (word.includes('*') && matchesAny(file, [word])),
      )
    )
      named.add(file);
  return named;
}

/** The sources a test file's path literals point at: relative to itself, or to the repository root. */
function readsOf(text, testFile, sources) {
  if (!READ_CALL.test(text)) return [];
  const reads = new Set();
  for (const match of text.matchAll(PATH_LITERAL)) {
    const literal = match[2];
    if (IMPORT_BEFORE.test(text.slice(Math.max(0, match.index - 40), match.index))) continue;
    const beside = posix.normalize(posix.join(posix.dirname(testFile), literal));
    const rooted = literal.replace(/^(?:\.{1,2}\/)+/, '');
    if (sources.has(beside)) reads.add(beside);
    else if (sources.has(rooted)) reads.add(rooted);
    if (reads.size >= MAX_READS) break;
  }
  return [...reads];
}

/**
 * Test files the testCommand does not run that read a source under ownedPaths.
 * With no testCommand every reader is listed; a command that names no test file
 * (`npm test`) may run them all, so nothing is claimed. Undefined on any doubt.
 */
export function findSourceReaders({ repoPath, ownedPaths = [], testCommand } = {}) {
  try {
    if (!repoPath || !ownedPaths.length) return undefined;
    const files = listFiles(repoPath);
    const testFiles = files.filter((file) => CODE_FILE.test(file) && isTestPath(file));
    const sources = new Set(files.filter((file) => !isTestPath(file) && matchesAny(file, ownedPaths)));
    if (!testFiles.length || !sources.size) return undefined;
    const run = namedByCommand(testCommand, testFiles);
    if (testCommand && !run.size) return undefined;
    const found = [];
    let scanned = 0;
    for (const file of testFiles) {
      if (run.has(file) || scanned > MAX_SCAN_BYTES) continue;
      let text;
      try {
        const size = statSync(join(repoPath, file)).size;
        if (size > MAX_FILE_BYTES) continue;
        scanned += size;
        text = readFileSync(join(repoPath, file), 'utf8');
      } catch {
        continue;
      }
      const reads = readsOf(text, file, sources);
      if (reads.length) found.push({ path: file, reads });
    }
    if (!found.length) return undefined;
    return { files: found.slice(0, MAX_SUITES), total: found.length };
  } catch {
    return undefined;
  }
}

/**
 * One warning line. With `changed` (the job's changed paths) only suites that
 * read a changed file are named; without it, every suite found at start.
 */
export function sourceReadersLine(found, { changed, render = String } = {}) {
  if (!Array.isArray(found?.files)) return '';
  const edited = changed && new Set(changed);
  const rows = found.files.flatMap((row) => {
    const reads = edited ? (row.reads ?? []).filter((path) => edited.has(path)) : (row.reads ?? []);
    return typeof row.path === 'string' && reads.length ? [{ path: row.path, reads }] : [];
  });
  if (!rows.length) return '';
  const shown = rows.slice(0, SHOWN).map((row) => render(row.path));
  const more = rows.length - shown.length;
  const sources = [...new Set(rows.flatMap((row) => row.reads))];
  const read = `${sources.slice(0, 4).map(render).join(', ')}${sources.length > 4 ? ` +${sources.length - 4} more` : ''}`;
  return `source-reader warning: ${rows.length} test file(s) outside testCommand read ${edited ? 'files this job changed' : 'files in ownedPaths'} as text (${read}): ${shown.join(', ')}${more ? ` (+${more} more)` : ''}; ${
    edited ? 'run them in the primary checkout' : 'add them to testCommand'
  }`;
}

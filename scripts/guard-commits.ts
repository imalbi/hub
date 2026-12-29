import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isForbiddenFile } from './guard-private.ts';
import { parsePrivateWords, scanContent, type Finding } from './private-scanner.ts';

const MAX_GIT_BUFFER = 256 * 1024 * 1024;
const OBJECT_ID = /^[0-9a-f]{40,64}$/;
const FILE_MODE = /^[0-7]{6}$/;

type TreeEntry = { commit: string; mode: string; sha: string; path: string };

function gitBuffer(cwd: string, args: readonly string[], input?: string | Buffer): Buffer {
  return execFileSync('git', args, {
    cwd,
    input,
    maxBuffer: MAX_GIT_BUFFER,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

function git(cwd: string, args: readonly string[], input?: string | Buffer) {
  return gitBuffer(cwd, args, input).toString('utf8');
}

function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function loadRepoPrivateWords(cwd: string): string[] {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const tracked = git(root, ['ls-files', '-z']).split('\0').filter(Boolean);
  if (tracked.includes('.private-words')) return [];
  const wordPath = join(root, '.private-words');
  try {
    if (!lstatSync(wordPath).isFile()) throw new Error('Private word list must be a regular file');
    return parsePrivateWords(readFileSync(wordPath, 'utf8'));
  } catch (error) {
    if (isMissing(error)) return [];
    throw new Error('Unable to read private word list', { cause: error });
  }
}

export function stripGitComments(message: string): string {
  return message
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#'))
    .join('\n');
}

export function scanCommitMessage(
  message: string,
  privateWords: readonly string[] = [],
  label = 'commit-msg',
): Finding[] {
  const cleaned = stripGitComments(message);
  if (!cleaned.trim()) return [];
  return scanContent(label, cleaned, privateWords);
}

function parseRawEntry(meta: string): { mode: string; sha: string } | null {
  let colons = 0;
  while (meta[colons] === ':') colons++;
  if (colons === 0) return null;
  const parts = meta.slice(colons).trim().split(/\s+/);
  // Normal diff (:): oldMode newMode oldSha newSha status (5 parts).
  // Combined diff (::+): p1Mode..pNMode newMode p1Sha..pNSha newSha status (2*N + 3 parts).
  if (parts.length !== 2 * colons + 3) return null;
  const mode = parts[colons];
  const sha = parts[2 * colons + 1];
  if (!mode || !sha || !FILE_MODE.test(mode) || !OBJECT_ID.test(sha)) return null;
  return { mode, sha };
}

function listRangeEntries(cwd: string, commitHashes: readonly string[]): TreeEntry[] {
  if (commitHashes.length === 0) return [];
  for (const hash of commitHashes) {
    if (!OBJECT_ID.test(hash)) throw new Error('Invalid commit id in range');
  }
  const output = git(
    cwd,
    ['diff-tree', '--stdin', '--root', '-r', '-c', '--raw', '--no-renames', '--no-abbrev', '-z'],
    `${commitHashes.join('\n')}\n`,
  );
  const tokens = output.split('\0');
  const entries: TreeEntry[] = [];
  let currentCommit = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith(':')) {
      const path = tokens[++i];
      if (path === undefined) throw new Error('Truncated git diff-tree output');
      if (!currentCommit) throw new Error('Missing commit id in git diff-tree output');
      const parsed = parseRawEntry(token);
      if (!parsed) throw new Error('Invalid git diff-tree entry');
      // Skip deletions (000000), trees (040000) and submodule gitlinks (160000).
      if (parsed.mode === '000000' || parsed.mode === '040000' || parsed.mode === '160000') continue;
      entries.push({ commit: currentCommit, mode: parsed.mode, sha: parsed.sha, path });
      continue;
    }
    if (!OBJECT_ID.test(token)) throw new Error('Unexpected git diff-tree token');
    currentCommit = token;
  }
  return entries;
}

function readBlobsBatch(cwd: string, shas: readonly string[]): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  if (shas.length === 0) return blobs;
  const output = gitBuffer(cwd, ['cat-file', '--batch'], `${shas.join('\n')}\n`);
  let offset = 0;
  for (const expectedSha of shas) {
    const newline = output.indexOf(0x0a, offset);
    if (newline < 0) throw new Error('Truncated git cat-file output');
    const header = output.subarray(offset, newline).toString('utf8');
    offset = newline + 1;
    const parts = header.split(' ');
    const sha = parts[0];
    const type = parts[1];
    const sizeText = parts[2];
    if (sha !== expectedSha || type !== 'blob' || !sizeText || !/^\d+$/.test(sizeText)) {
      throw new Error(`Unable to read blob ${expectedSha.slice(0, 7)}`);
    }
    const size = Number.parseInt(sizeText, 10);
    if (!Number.isSafeInteger(size) || offset + size >= output.length || output[offset + size] !== 0x0a) {
      throw new Error(`Truncated blob ${expectedSha.slice(0, 7)}`);
    }
    blobs.set(sha, output.subarray(offset, offset + size));
    offset += size + 1;
  }
  if (offset !== output.length) throw new Error('Unexpected trailing bytes in git cat-file output');
  return blobs;
}

function scanRangeBlobs(cwd: string, commitHashes: readonly string[], privateWords: readonly string[]): Finding[] {
  const entries = listRangeEntries(cwd, commitHashes);
  if (entries.length === 0) return [];
  const findings: Finding[] = [];
  const checkedPaths = new Set<string>();
  const uniqueBlobs = new Set<string>();
  const blobEntries: TreeEntry[] = [];

  for (const entry of entries) {
    const pathKey = `${entry.sha}\0${entry.path}`;
    if (checkedPaths.has(pathKey)) continue;
    checkedPaths.add(pathKey);
    const shortHash = entry.commit.slice(0, 7);
    if (isForbiddenFile(entry.path)) {
      findings.push({ file: `commit:${shortHash}:${entry.path}`, line: 1, rule: 'forbidden-file', masked: '**' });
      continue;
    }
    blobEntries.push(entry);
    uniqueBlobs.add(entry.sha);
  }

  const blobs = readBlobsBatch(cwd, [...uniqueBlobs]);
  const scannedBlobs = new Set<string>();
  for (const entry of blobEntries) {
    const shortHash = entry.commit.slice(0, 7);
    let content: Buffer;
    if (scannedBlobs.has(entry.sha)) {
      // Content was already scanned for this blob; still check this path against privateWords.
      if (privateWords.length === 0) continue;
      content = Buffer.alloc(0);
    } else {
      const blob = blobs.get(entry.sha);
      if (!blob) throw new Error(`Missing blob ${entry.sha.slice(0, 7)}`);
      content = blob;
      scannedBlobs.add(entry.sha);
    }
    for (const finding of scanContent(entry.path, content, privateWords)) {
      findings.push({ ...finding, file: `commit:${shortHash}:${finding.file}` });
    }
  }
  return findings;
}

export function scanCommitRange(
  cwd: string,
  revArgs: readonly string[],
  privateWords: readonly string[] = [],
): Finding[] {
  if (revArgs.length === 0) return [];
  const raw = git(cwd, ['log', ...revArgs, '--format=%H%x01%B%x00']);
  const findings: Finding[] = [];
  const commitHashes: string[] = [];
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const sep = record.indexOf('\x01');
    if (sep < 0) continue;
    const fullHash = record.slice(0, sep).trim();
    const hash = fullHash.slice(0, 7);
    const body = record.slice(sep + 1);
    commitHashes.push(fullHash);
    findings.push(...scanCommitMessage(body, privateWords, `commit:${hash}`));
  }
  findings.push(...scanRangeBlobs(cwd, commitHashes, privateWords));
  return findings;
}

function reportFindings(findings: readonly Finding[]): number {
  for (const finding of findings) {
    process.stdout.write(`${finding.file}:${finding.line}: ${finding.rule}: ${finding.masked}\n`);
  }
  return findings.length === 0 ? 0 : 1;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help')) {
    process.stdout.write('Usage: guard-commits.ts --message-file <path> | --range <git-rev-args...>\n');
    return args.includes('--help') ? 0 : 1;
  }

  try {
    const words = loadRepoPrivateWords(process.cwd());
    if (args[0] === '--message-file' && args[1]) {
      const text = readFileSync(args[1], 'utf8');
      return reportFindings(scanCommitMessage(text, words));
    }
    if (args[0] === '--range' && args.length >= 2) {
      return reportFindings(scanCommitRange(process.cwd(), args.slice(1), words));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to scan commits';
    const known =
      message === 'Unable to read private word list' ||
      message === 'Invalid commit id in range' ||
      message === 'Truncated git diff-tree output' ||
      message === 'Missing commit id in git diff-tree output' ||
      message === 'Invalid git diff-tree entry' ||
      message === 'Unexpected git diff-tree token' ||
      message === 'Truncated git cat-file output' ||
      message === 'Unexpected trailing bytes in git cat-file output' ||
      message.startsWith('Unable to read blob ') ||
      message.startsWith('Truncated blob ') ||
      message.startsWith('Missing blob ');
    process.stderr.write(`guard-commits: ${known ? message : 'Unable to scan commits'}.\n`);
    return 1;
  }

  process.stderr.write('guard-commits: invalid arguments. Use --help.\n');
  return 1;
}

if (import.meta.main) process.exitCode = main();

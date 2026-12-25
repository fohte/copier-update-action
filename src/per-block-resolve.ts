import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import * as core from '@actions/core'
import { Result } from 'neverthrow'

import { resolveJsonKeyConflicts } from '#json-key-conflict'
import { inventsEntries, resolveTemplateBumps } from '#keyed-lines'
import { mergeSides, readMergeSides, type Sides } from '#merge-sides'
import { ownKeys, releaseKeys } from '#owned-keys'
import { resolveVersionConflicts } from '#version-conflict'

// Anchored to a whole line (optionally CRLF) so a source file that merely
// mentions the marker string (e.g. this constant, a test fixture) isn't
// mistaken for an unresolved conflict.
const CONFLICT_MARKER_RE = /^<<<<<<< before updating\r?$/m

const STRUCTURED_FILE_RE = /\.(json[5c]?|toml|ya?ml)$/
const JSON_FILE_RE = /\.json[5c]?$/

// mergiraf defaults --keep-backup to true, writing a `<file>.orig` copy of
// the pre-resolution content that is never cleaned up and ends up committed
// by the workflow's `git add -A` step.
const runMergiraf = Result.fromThrowable(
  (mergirafBin: string, filePath: string) =>
    execFileSync(mergirafBin, ['solve', filePath, '--keep-backup=false'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    }),
  (caught: unknown) => caught,
)

const readConflictFile = Result.fromThrowable(
  (filePath: string) => readFileSync(filePath, 'utf8'),
  (caught: unknown) => caught,
)

const writeConflictFile = Result.fromThrowable(
  (filePath: string, content: string) => {
    writeFileSync(filePath, content)
  },
  (caught: unknown) => caught,
)

// Runs one resolver stage: writes its output back to disk when it changed
// anything, and falls back to the pre-stage content (rather than aborting
// the rest of the pipeline) if the write itself fails.
function applyResolver(
  filePath: string,
  content: string,
  resolve: (content: string) => string,
  label: string,
): string {
  const resolved = resolve(content)
  if (resolved === content) return content

  const writeResult = writeConflictFile(filePath, resolved)
  if (writeResult.isErr()) {
    const caught = writeResult.error
    const detail = caught instanceof Error ? caught.message : String(caught)
    core.warning(`failed to write ${filePath} after ${label}: ${detail}`)
    return content
  }

  core.info(`resolved ${label}`)
  return resolved
}

// Runs every stage on `filePath`, whose content is `input`. `sides` are what it
// was merged from, given when it has conflicts.
function runStages(
  filePath: string,
  input: string,
  mergirafBin: string,
  sides: Sides | undefined,
): void {
  let exitStatus = 0
  const solveResult = runMergiraf(mergirafBin, filePath)
  if (solveResult.isErr()) {
    const caught = solveResult.error
    const status =
      caught !== null &&
      typeof caught === 'object' &&
      'status' in caught &&
      typeof caught.status === 'number'
        ? caught.status
        : undefined
    // Exit 1 = mergiraf could not process the file (e.g. unsupported language
    // for the file extension). Exit 2 = partial resolution; mergiraf rewrote
    // the file in place with conflict markers still surrounding the regions
    // it could not solve. Both are expected outcomes — the marker-presence
    // check below decides whether the file is resolved.
    if (status !== 1 && status !== 2) {
      const stderr =
        caught !== null && typeof caught === 'object' && 'stderr' in caught
          ? String(caught.stderr).trim()
          : ''
      const detail = caught instanceof Error ? caught.message : String(caught)
      core.warning(
        stderr === ''
          ? `mergiraf solve failed: ${detail}`
          : `mergiraf solve failed: ${detail}\n${stderr}`,
      )
    }
    exitStatus = status ?? -1
  }

  // Any I/O failure here (permissions changed, file removed, etc.) must stay
  // local to this file so the caller can keep processing the rest of the
  // conflict list. Surface it as a warning annotation and move on.
  const readResult = readConflictFile(filePath)
  if (readResult.isErr()) {
    const caught = readResult.error
    const detail = caught instanceof Error ? caught.message : String(caught)
    core.warning(`failed to read ${filePath} after mergiraf: ${detail}`)
    return
  }
  let content = readResult.value
  const isStructured = STRUCTURED_FILE_RE.test(filePath)

  if (
    isStructured &&
    sides !== undefined &&
    inventsEntries([sides.before, sides.base, sides.after], content)
  ) {
    const restoreResult = writeConflictFile(filePath, input)
    if (restoreResult.isErr()) {
      const caught = restoreResult.error
      const detail = caught instanceof Error ? caught.message : String(caught)
      core.warning(
        `failed to restore ${filePath}, check the mergiraf result by hand: ${detail}`,
      )
      return
    }
    content = input
    core.info(
      'discarded the mergiraf result: it gave a name a value found on no side',
    )
  }

  // JSON key-level merge runs first so it can isolate a single genuinely
  // conflicting key (e.g. a version string) away from keys that only one
  // side touched; the version-conflict pass below then has a clean
  // single-line block to resolve instead of a multi-key hunk it can't
  // safely split.
  if (CONFLICT_MARKER_RE.test(content)) {
    content = applyResolver(
      filePath,
      content,
      resolveJsonKeyConflicts,
      'a package.json-style key conflict via key-level merge',
    )
  }

  if (sides !== undefined && CONFLICT_MARKER_RE.test(content)) {
    content = applyResolver(
      filePath,
      content,
      (current) =>
        resolveTemplateBumps(
          current,
          sides.before,
          JSON_FILE_RE.test(filePath),
          isStructured,
        ),
      'the version bumps of a block, keeping removed entries removed',
    )
  }

  if (CONFLICT_MARKER_RE.test(content)) {
    const { content: resolved, resolvedCount } =
      resolveVersionConflicts(content)
    if (resolved !== content) {
      const writeResult = writeConflictFile(filePath, resolved)
      if (writeResult.isErr()) {
        // Same rationale as the read above: keep the failure local to this
        // file rather than aborting the rest of the conflict list. `content`
        // is left at its pre-write value since the file on disk was not
        // actually updated.
        const caught = writeResult.error
        const detail = caught instanceof Error ? caught.message : String(caught)
        core.warning(
          `failed to write ${filePath} after version-conflict resolution: ${detail}`,
        )
      } else {
        content = resolved
        if (resolvedCount > 0) {
          core.info('resolved a version-only conflict via semver comparison')
        }
      }
    }
  }

  if (CONFLICT_MARKER_RE.test(content)) {
    // Include the exit status so callers can distinguish "mergiraf gave up
    // without touching the file" (exit 1) from "mergiraf resolved some blocks
    // but left the rest as smaller markers" (exit 2).
    core.info(
      `unresolved: conflict markers remain (mergiraf exit ${String(exitStatus)})`,
    )
  } else {
    core.info('resolved')
  }
}

const makeScratchDir = Result.fromThrowable(
  () => mkdtempSync(join(tmpdir(), 'conflicts-')),
  (caught: unknown) => caught,
)

const removeScratchDir = Result.fromThrowable(
  (dir: string) => {
    rmSync(dir, { recursive: true, force: true })
  },
  (caught: unknown) => caught,
)

// Merges the file again with the owner of each pin line written into its key,
// and runs the stages on a scratch copy, so that those keys never reach
// `filePath` even when a step fails.
function resolveStructured(
  dir: string,
  filePath: string,
  input: string,
  mergirafBin: string,
): void {
  const sides = readMergeSides(dir, filePath, input)
  const owned: Sides = {
    before: ownKeys(sides.before),
    base: ownKeys(sides.base),
    after: ownKeys(sides.after),
  }
  if (
    owned.before === sides.before &&
    owned.base === sides.base &&
    owned.after === sides.after
  ) {
    runStages(filePath, input, mergirafBin, sides)
    return
  }

  if (!sides.fromStages) {
    core.info(
      `no index stages matching ${filePath}, rebuilt them from its markers`,
    )
  }
  const workPath = join(dir, basename(filePath))
  const merged = mergeSides(dir, owned)
  const written =
    merged === undefined ? undefined : writeConflictFile(workPath, merged)
  if (merged === undefined || written === undefined || written.isErr()) {
    core.warning(`failed to merge ${filePath} again, leaving its conflicts`)
    return
  }
  if (CONFLICT_MARKER_RE.test(merged)) {
    runStages(workPath, merged, mergirafBin, owned)
  }
  const result = readConflictFile(workPath).andThen((content) =>
    writeConflictFile(filePath, releaseKeys(content)),
  )
  if (result.isErr()) {
    const caught = result.error
    const detail = caught instanceof Error ? caught.message : String(caught)
    core.warning(`failed to write ${filePath}: ${detail}`)
  }
}

function resolveFile(filePath: string, mergirafBin: string): void {
  const inputResult = readConflictFile(filePath)
  if (inputResult.isErr()) {
    const caught = inputResult.error
    const detail = caught instanceof Error ? caught.message : String(caught)
    core.warning(`failed to read ${filePath} before mergiraf: ${detail}`)
    return
  }
  const input = inputResult.value

  if (!CONFLICT_MARKER_RE.test(input)) {
    runStages(filePath, input, mergirafBin, undefined)
    return
  }
  const dir = makeScratchDir()
  if (dir.isErr()) {
    core.warning(`failed to make a scratch directory, leaving ${filePath}`)
    return
  }
  if (STRUCTURED_FILE_RE.test(filePath)) {
    resolveStructured(dir.value, filePath, input, mergirafBin)
  } else {
    const sides = readMergeSides(dir.value, filePath, input)
    runStages(filePath, input, mergirafBin, sides)
  }
  const removed = removeScratchDir(dir.value)
  if (removed.isErr()) {
    core.warning(`failed to remove ${dir.value}`)
  }
}

export function resolveConflicts(
  filePaths: string[],
  mergirafBin: string,
): Promise<void> {
  for (const filePath of filePaths) {
    core.startGroup(filePath)
    resolveFile(filePath, mergirafBin)
    core.endGroup()
  }
  return Promise.resolve()
}

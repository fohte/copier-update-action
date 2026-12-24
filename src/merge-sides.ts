import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { Result } from 'neverthrow'

import {
  AFTER_MARKER,
  BASE_MARKER,
  BEFORE_MARKER,
  forEachConflictBlock,
  type ParsedBlock,
} from '#conflict-block'

/** The versions of a file that a 3-way merge takes. */
export interface Sides {
  before: string
  base: string
  after: string
}

const writeSides = Result.fromThrowable(
  (dir: string, sides: Sides) => {
    writeFileSync(join(dir, 'before'), sides.before)
    writeFileSync(join(dir, 'base'), sides.base)
    writeFileSync(join(dir, 'after'), sides.after)
  },
  (caught: unknown) => caught,
)

/**
 * Merges the sides the way copier does, using `dir` for scratch files. Returns
 * undefined when git cannot merge them.
 */
export function mergeSides(dir: string, sides: Sides): string | undefined {
  const written = writeSides(dir, sides)
  if (written.isErr()) return undefined
  const { status, stdout } = spawnSync(
    'git',
    [
      'merge-file',
      '-p',
      '--diff3',
      ...['-L', BEFORE_MARKER.slice(8), '-L', BASE_MARKER.slice(8)],
      ...['-L', AFTER_MARKER.slice(8), 'before', 'base', 'after'],
    ],
    { cwd: dir, encoding: 'utf8', maxBuffer: Infinity },
  )
  // git merge-file exits with the number of conflicts, and 255 on failure.
  return status !== null && status < 128 ? stdout : undefined
}

// copier records the three versions of a conflicted file as index stages.
function indexStage(filePath: string, stage: number): string | undefined {
  const { status, stdout } = spawnSync(
    'git',
    ['cat-file', 'blob', `:${String(stage)}:./${basename(filePath)}`],
    { cwd: dirname(filePath), encoding: 'utf8', maxBuffer: Infinity },
  )
  return status === 0 ? stdout : undefined
}

function indexSides(filePath: string): Sides | undefined {
  const before = indexStage(filePath, 2)
  const base = indexStage(filePath, 1)
  const after = indexStage(filePath, 3)
  if (before === undefined || base === undefined || after === undefined) {
    return undefined
  }
  return { before, base, after }
}

// shortcut: lines outside the markers are already merged, so every side shows
// the merged value there; only the index stages give the exact sides.
function markerSides(content: string): Sides {
  const side = (pick: (block: ParsedBlock) => string[]): string =>
    forEachConflictBlock(content, pick)
  return {
    before: side((block) => block.before),
    base: side((block) => block.base),
    after: side((block) => block.after),
  }
}

/** Sides, and whether they are the exact originals. */
export interface ReadSides extends Sides {
  fromStages: boolean
}

/**
 * The three versions `content` was merged from: the index stages when merging
 * them again gives exactly `content`, else what its markers tell.
 */
export function readMergeSides(
  dir: string,
  filePath: string,
  content: string,
): ReadSides {
  const stages = indexSides(filePath)
  return stages !== undefined && mergeSides(dir, stages) === content
    ? { ...stages, fromStages: true }
    : { ...markerSides(content), fromStages: false }
}

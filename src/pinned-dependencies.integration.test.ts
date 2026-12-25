import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mergeSides } from '#merge-sides'
import { resolveConflicts } from '#per-block-resolve'
import { MERGIRAF_BIN_PATH } from '#test/mergiraf-bin'

vi.mock('@actions/core', () => ({
  startGroup: vi.fn(),
  endGroup: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}))

interface Case {
  title: string
  file: string
  before: string[]
  base: string[]
  after: string[]
  expected: string[]
}

const text = (lines: string[]): string => lines.map((l) => `${l}\n`).join('')

const block = (before: string[], base: string[], after: string[]): string[] => [
  '<<<<<<< before updating',
  ...before,
  '||||||| last update',
  ...base,
  '=======',
  ...after,
  '>>>>>>> after updating',
]

const digest = (char: string): string => `sha256:${char.repeat(64)}`
const install = (version: string): string =>
  `RUN npm install -g foo@${version} && foo enable`
const image = (version: string, char: string): string =>
  `FROM host.example:5000/foo:${version}-aaa-bbb@${digest(char)} AS base`
// A case where the template bumps the single line `base` into `after`, between
// two lines that stay. Without `expected`, the block stays conflicted.
const oneLine = (
  title: string,
  file: string,
  before: string[],
  base: string,
  after: string,
  expected?: string[],
): Case => {
  const wrap = (lines: string[]): string[] => ['first', ...lines, 'last']
  return {
    title,
    file,
    before: wrap(before),
    base: wrap([base]),
    after: wrap([after]),
    expected: wrap(expected ?? block(before, [base], [after])),
  }
}
const slim = (name: string, char: string): string =>
  `FROM ${name}:slim@${digest(char)}`
const script = (name: string, command: string): string[] => [
  '{',
  '  "scripts": {',
  `    "${name}": "${command}"`,
  '  }',
  '}',
]

const cases: Case[] = [
  {
    title: 'keeps a removed dependency whose name is still mentioned',
    file: 'Dockerfile',
    before: ['FROM bar:3.4.5-slim AS base', 'RUN foo enable', 'CMD ["foo"]'],
    base: [
      'FROM bar:3.4.5-slim AS base',
      '# see https://example.com/foo',
      install('1.2.3'),
      'CMD ["foo"]',
    ],
    after: [
      'FROM bar:3.5.0-slim AS base',
      '# see https://example.com/foo',
      install('1.3.0'),
      'CMD ["foo"]',
    ],
    expected: ['FROM bar:3.5.0-slim AS base', 'RUN foo enable', 'CMD ["foo"]'],
  },
  {
    title: 'keeps the conflict for a dependency pinned in another way',
    file: 'Dockerfile',
    before: ['FROM base', install('latest')],
    base: ['FROM base', install('1.2.3')],
    after: ['FROM base', install('1.3.0')],
    expected: [
      'FROM base',
      ...block([install('latest')], [install('1.2.3')], [install('1.3.0')]),
    ],
  },
  {
    title: 'keeps an image replaced by one of another registry path',
    file: 'Dockerfile',
    before: ['FROM host.example:5000/bar:1.0.0 AS base'],
    base: [image('1.2.3', 'a')],
    after: [image('1.3.0', 'b')],
    expected: ['FROM host.example:5000/bar:1.0.0 AS base'],
  },
  {
    title: 'does not take a name with a path for the bare name',
    file: 'Dockerfile',
    before: ['FROM example/foo:1.0.0'],
    base: ['FROM foo:1.2.3'],
    after: ['FROM foo:1.3.0'],
    expected: ['FROM example/foo:1.0.0'],
  },
  {
    title: 'bumps the line left as it was and drops the removed one',
    file: 'setup.sh',
    before: ['pip install bar==2.0.0'],
    base: ['pip install foo==1.2.3', 'pip install bar==2.0.0'],
    after: ['pip install foo==1.3.0', 'pip install bar==2.1.0'],
    expected: ['pip install bar==2.1.0'],
  },
  {
    title: 'looks only at the bumped dependencies of a line',
    file: 'setup.sh',
    before: ['npm i -g bar@2.0.0'],
    base: ['npm i -g foo@1.0.0 bar@2.0.0'],
    after: ['npm i -g foo@1.1.0 bar@2.0.0'],
    expected: ['npm i -g bar@2.0.0'],
  },
  {
    title: 'keeps the conflict for a spaced version range',
    file: 'requirements.txt',
    before: ['foo >= 1'],
    base: ['foo==1.2.3'],
    after: ['foo==1.3.0'],
    expected: block(['foo >= 1'], ['foo==1.2.3'], ['foo==1.3.0']),
  },
  {
    title: 'keeps the conflict for a spaced comparison',
    file: 'requirements.txt',
    before: ['foo > 1'],
    base: ['foo==1.2.3'],
    after: ['foo==1.3.0'],
    expected: block(['foo > 1'], ['foo==1.2.3'], ['foo==1.3.0']),
  },
  {
    title: 'keeps the conflict for a dependency given extras',
    file: 'setup.sh',
    before: ['pip install foo[bar]==1.2.3'],
    base: ['pip install foo==1.2.3'],
    after: ['pip install foo==1.3.0'],
    expected: block(
      ['pip install foo[bar]==1.2.3'],
      ['pip install foo==1.2.3'],
      ['pip install foo==1.3.0'],
    ),
  },
  {
    title: 'does not count a comment as pinning the dependency',
    file: 'Dockerfile',
    before: ['FROM base', '# was foo@1.2.3'],
    base: ['FROM base', install('1.2.3')],
    after: ['FROM base', install('1.3.0')],
    expected: ['FROM base', '# was foo@1.2.3'],
  },
  {
    title: 'keeps the conflict when one of two bumped dependencies remains',
    file: 'setup.sh',
    before: ['npm i -g bar@2.0.0'],
    base: ['npm i -g foo@1.0.0 bar@2.0.0'],
    after: ['npm i -g foo@1.1.0 bar@2.1.0'],
    expected: block(
      ['npm i -g bar@2.0.0'],
      ['npm i -g foo@1.0.0 bar@2.0.0'],
      ['npm i -g foo@1.1.0 bar@2.1.0'],
    ),
  },
  {
    title: 'keeps a removed commit hash removed',
    file: 'Dockerfile',
    before: ['FROM base'],
    base: ['FROM base', `ARG FOO_REF=${'a'.repeat(40)}`],
    after: ['FROM base', `ARG FOO_REF=${'b'.repeat(40)}`],
    expected: ['FROM base'],
  },
  {
    title: 'keeps the conflict for a version without a name',
    file: 'build.sh',
    before: ['make test'],
    base: ['make dist VERSION=1.0.0'],
    after: ['make dist VERSION=1.1.0'],
    expected: block(
      ['make test'],
      ['make dist VERSION=1.0.0'],
      ['make dist VERSION=1.1.0'],
    ),
  },
  {
    title: 'keeps the conflict when the template changed more than the version',
    file: 'build.sh',
    before: ['make test'],
    base: ['npx foo@1.2.3'],
    after: ['npx foo@1.3.0 --all'],
    expected: block(['make test'], ['npx foo@1.2.3'], ['npx foo@1.3.0 --all']),
  },
  {
    title: 'keeps a removed one-line workflow command removed',
    file: 'ci.yml',
    before: ['steps:', '  - run: make'],
    base: ['steps:', '  - run: npx @example/foo@^1.2.3', '  - run: make'],
    after: ['steps:', '  - run: npx @example/foo@^1.3.0', '  - run: make'],
    expected: ['steps:', '  - run: make'],
  },
  {
    title: 'keeps a removed line of a workflow script removed',
    file: 'ci.yml',
    before: ['- run: |', '    make'],
    base: ['- run: |', '    go run example.com/foo@v1.2.3', '    make'],
    after: ['- run: |', '    go run example.com/foo@v1.3.0', '    make'],
    expected: ['- run: |', '    make'],
  },
  {
    title: 'keeps a command whose key remains without the dependency',
    file: 'package.json',
    before: script('lint', 'bar .'),
    base: script('lint', 'npx foo@1.2.3 .'),
    after: script('lint', 'npx foo@1.3.0 .'),
    expected: script('lint', 'bar .'),
  },
  {
    title: 'ignores a pin the template added outside the conflict',
    file: 'Dockerfile',
    before: ['FROM qux:1.0.0', 'RUN a', 'RUN b', 'RUN c'],
    base: ['FROM bar:1.2.3', 'RUN a', 'RUN b', 'RUN c'],
    after: ['FROM bar:1.3.0', 'RUN a', 'RUN b', 'RUN c', 'FROM bar:1.3.0'],
    expected: ['FROM qux:1.0.0', 'RUN a', 'RUN b', 'RUN c', 'FROM bar:1.3.0'],
  },
  oneLine(
    'keeps a removed quoted assignment removed',
    'a.sh',
    [],
    'FOO_VERSION="1.2.3"',
    'FOO_VERSION="1.3.0"',
    [],
  ),
  oneLine(
    'keeps a removed exported quoted assignment removed',
    'a.sh',
    ['make'],
    "export FOO_VERSION='1.2.3'",
    "export FOO_VERSION='1.3.0'",
    ['make'],
  ),
  oneLine(
    'keeps a removed quoted ENV removed',
    'Dockerfile',
    ['ENV BAR=1'],
    'ENV FOO_VERSION="1.2.3"',
    'ENV FOO_VERSION="1.3.0"',
    ['ENV BAR=1'],
  ),
  oneLine(
    'keeps a removed quoted assignment in a workflow command removed',
    'ci.yml',
    ['- run: make'],
    '- run: FOO_VERSION="1.2.3" make',
    '- run: FOO_VERSION="1.3.0" make',
    ['- run: make'],
  ),
  oneLine(
    'keeps the conflict for a quoted version without a name',
    'a.sh',
    ['make'],
    'make dist version="1.2.3"',
    'make dist version="1.3.0"',
  ),
  oneLine(
    'keeps an image replaced by another with the same tag',
    'Dockerfile',
    [slim('bar', 'c')],
    slim('foo', 'a'),
    slim('foo', 'b'),
    [slim('bar', 'c')],
  ),
  oneLine(
    'keeps a replaced image given through an argument',
    'Dockerfile',
    [`ARG BASE=bar@${digest('c')}`],
    `ARG BASE=foo@${digest('a')}`,
    `ARG BASE=foo@${digest('b')}`,
    [`ARG BASE=bar@${digest('c')}`],
  ),
  oneLine(
    'keeps a removed image of an option removed while the option remains',
    'Dockerfile',
    ['COPY --from=builder /a /b'],
    `COPY --from=foo@${digest('a')} /a /b`,
    `COPY --from=foo@${digest('b')} /a /b`,
    ['COPY --from=builder /a /b'],
  ),
  oneLine(
    'keeps the conflict for an image moved out of an argument',
    'Dockerfile',
    [`FROM foo@${digest('a')}`],
    `ARG BASE=foo@${digest('a')}`,
    `ARG BASE=foo@${digest('b')}`,
  ),
  oneLine(
    'keeps the conflict for a dependency whose digest was dropped',
    'Dockerfile',
    ['FROM foo:slim'],
    slim('foo', 'a'),
    slim('foo', 'b'),
  ),
  oneLine(
    'does not read a redirect as a version',
    'a.sh',
    ['foo >/dev/null', 'foo > log.txt'],
    'npm i -g foo@1.2.3',
    'npm i -g foo@1.3.0',
    ['foo >/dev/null', 'foo > log.txt'],
  ),
  oneLine(
    'keeps the conflict for a dependency given by a url',
    'requirements.txt',
    ['foo @ https://example.com/foo.whl'],
    'foo==1.2.3',
    'foo==1.3.0',
  ),
  oneLine(
    'keeps the conflict for a dependency given a spaced version',
    'Dockerfile',
    ['ENV FOO_VERSION 1.2.3'],
    'ARG FOO_VERSION=1.2.3',
    'ARG FOO_VERSION=1.3.0',
  ),
  oneLine(
    'keeps the conflict for a dependency given a quoted spaced version',
    'Dockerfile',
    ['ENV FOO_VERSION "1.2.3"'],
    'ARG FOO_VERSION="1.2.3"',
    'ARG FOO_VERSION="1.3.0"',
  ),
  {
    title: 'keeps a replaced image of a service named after it',
    file: 'compose.yml',
    before: ['services:', '  foo:', '    image: example/bar:2'],
    base: ['services:', '  foo:', '    image: foo:1.2.3'],
    after: ['services:', '  foo:', '    image: foo:1.3.0'],
    expected: ['services:', '  foo:', '    image: example/bar:2'],
  },
  oneLine(
    'keeps the conflict for a quoted key that moved to a table',
    'pyproject.toml',
    ['[dependencies.foo]', 'version = "1.2.3"'],
    'foo="1.2.3"',
    'foo="1.3.0"',
  ),
]

describe('resolveConflicts (real mergiraf binary) — pinned dependencies', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pinned-dependencies-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const git = (args: string[], input = ''): string =>
    execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', input })

  it.each(cases)('$title', async ({ file, before, base, after, expected }) => {
    const path = join(tmpDir, file)
    const merged = mergeSides(tmpDir, {
      before: text(before),
      base: text(base),
      after: text(after),
    })
    writeFileSync(path, merged ?? '')
    // Records the versions as index stages, as copier does.
    git(['init', '-q'])
    const entries = [base, before, after].map((lines, i) => {
      const blob = git(['hash-object', '-w', '--stdin'], text(lines)).trim()
      return `100644 ${blob} ${String(i + 1)}\t${file}\n`
    })
    git(['update-index', '--index-info'], entries.join(''))

    await resolveConflicts([path], MERGIRAF_BIN_PATH)

    expect(readFileSync(path, 'utf8')).toEqual(text(expected))
  })
})

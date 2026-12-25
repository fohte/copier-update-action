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

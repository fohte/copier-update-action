import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { chmod, mkdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { restoreCache, saveCache } from '@actions/cache'
import { addPath, warning } from '@actions/core'
import { ok, type Result } from 'neverthrow'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Exec } from '#exec'
import { installMergiraf } from '#mergiraf'
import { mergirafInstallArgs } from '#mergiraf-install'
import { MERGIRAF_VERSION } from '#mergiraf-version'

vi.mock('@actions/core', () => ({
  addPath: vi.fn(),
  warning: vi.fn(),
}))

vi.mock('@actions/cache', () => ({
  restoreCache: vi.fn(),
  saveCache: vi.fn(),
}))

interface ExecCall {
  commandLine: string
  args: string[]
}

const createFakeExec = (
  binPathToCreate: string,
): { exec: Exec; calls: ExecCall[] } => {
  const calls: ExecCall[] = []
  const exec: Exec = async (commandLine, args = []) => {
    calls.push({ commandLine, args })
    if (commandLine === 'bash') {
      await writeFile(binPathToCreate, '')
    }
    return 0
  }
  return { exec, calls }
}

const stubPlatform = (platform: NodeJS.Platform, arch: string): void => {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  })
  Object.defineProperty(process, 'arch', { value: arch, configurable: true })
}

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

interface DownloadScriptScenario {
  name: string
  curlFails: boolean
  tarFails: boolean
  cargoFails: boolean
}

interface DownloadScriptResult {
  status: number | null
  stdout: string
  curlArgs: string[] | null
  tarArgs: string[] | null
  cargoArgs: string[] | null
  cargoToolchain: string | null
  archiveRemoved: boolean | null
  binaryContent: string | null
}

const readArgs = (path: string): string[] | null => {
  if (!existsSync(path)) return null
  return readFileSync(path, 'utf8').trimEnd().split('\n')
}

const writeExecutable = async (
  path: string,
  content: string,
): Promise<void> => {
  await writeFile(path, content)
  await chmod(path, 0o755)
}

const runDownloadScript = async (
  scenario: DownloadScriptScenario,
): Promise<DownloadScriptResult> => {
  const scenarioDir = join(fakeHome, scenario.name)
  const fakeBinDir = join(scenarioDir, 'fake-bin')
  const root = join(scenarioDir, 'install-root')
  const destination = join(root, 'bin')
  const logDir = join(scenarioDir, 'logs')
  const curlLog = join(logDir, 'curl-args')
  const tarLog = join(logDir, 'tar-args')
  const cargoLog = join(logDir, 'cargo-args')
  const cargoToolchainLog = join(logDir, 'cargo-toolchain')

  await Promise.all([
    mkdir(fakeBinDir, { recursive: true }),
    mkdir(destination, { recursive: true }),
    mkdir(logDir, { recursive: true }),
  ])
  await Promise.all([
    writeExecutable(
      join(fakeBinDir, 'curl'),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_LOG"
if [ "$CURL_FAILS" = "1" ]; then
  exit 22
fi
output=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    shift
    output="$1"
    break
  fi
  shift
done
printf 'archive data' > "$output"
`,
    ),
    writeExecutable(
      join(fakeBinDir, 'tar'),
      `#!/bin/sh
printf '%s\\n' "$@" > "$TAR_LOG"
destination=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-C" ]; then
    shift
    destination="$1"
  fi
  shift
done
mkdir -p "$destination"
if [ "$TAR_FAILS" = "1" ]; then
  printf 'partial binary' > "$destination/mergiraf"
  exit 2
fi
printf 'archive binary' > "$destination/mergiraf"
`,
    ),
    writeExecutable(
      join(fakeBinDir, 'cargo'),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CARGO_LOG"
printf '%s' "$RUSTUP_TOOLCHAIN" > "$CARGO_TOOLCHAIN_LOG"
if [ "$CARGO_FAILS" = "1" ]; then
  exit 101
fi
root=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--root" ]; then
    shift
    root="$1"
  fi
  shift
done
mkdir -p "$root/bin"
printf 'cargo binary' > "$root/bin/mergiraf"
`,
    ),
  ])

  const result = spawnSync(
    'bash',
    mergirafInstallArgs(
      'https://downloads.example.invalid/archive.tar.gz',
      root,
      'v1.2.3',
    ),
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBinDir}${delimiter}${process.env['PATH'] ?? ''}`,
        CURL_LOG: curlLog,
        CURL_FAILS: scenario.curlFails ? '1' : '0',
        TAR_LOG: tarLog,
        TAR_FAILS: scenario.tarFails ? '1' : '0',
        CARGO_LOG: cargoLog,
        CARGO_TOOLCHAIN_LOG: cargoToolchainLog,
        CARGO_FAILS: scenario.cargoFails ? '1' : '0',
      },
    },
  )

  const curlArgs = readArgs(curlLog)
  const archiveIndex = curlArgs?.indexOf('-o') ?? -1
  const archivePath =
    archiveIndex >= 0 ? curlArgs?.[archiveIndex + 1] : undefined
  const normalizeArgs = (args: string[] | null): string[] | null =>
    args?.map((arg) => {
      if (arg === archivePath) return '<archive>'
      if (arg === destination) return '<destination>'
      if (arg === root) return '<root>'
      return arg
    }) ?? null
  const binaryPath = join(root, 'bin', 'mergiraf')

  return {
    status: result.status,
    stdout: result.stdout.trimEnd(),
    curlArgs: normalizeArgs(curlArgs),
    tarArgs: normalizeArgs(readArgs(tarLog)),
    cargoArgs: normalizeArgs(readArgs(cargoLog)),
    cargoToolchain: existsSync(cargoToolchainLog)
      ? readFileSync(cargoToolchainLog, 'utf8')
      : null,
    archiveRemoved: archivePath === undefined ? null : !existsSync(archivePath),
    binaryContent: existsSync(binaryPath)
      ? readFileSync(binaryPath, 'utf8')
      : null,
  }
}

const originalHome = process.env['HOME']
const originalPlatform = process.platform
const originalArch = process.arch

let fakeHome: string

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), 'mergiraf-test-'))
  process.env['HOME'] = fakeHome
  vi.mocked(addPath).mockClear()
  vi.mocked(warning).mockClear()
  vi.mocked(restoreCache).mockReset().mockResolvedValue(undefined)
  vi.mocked(saveCache).mockReset().mockResolvedValue(0)
})

afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true })
  process.env['HOME'] = originalHome
  stubPlatform(originalPlatform, originalArch)
})

describe('installMergiraf on linux/x64', () => {
  let binDir: string
  let binPath: string
  let calls: ExecCall[]
  let result: Result<string, Error>

  beforeEach(async () => {
    stubPlatform('linux', 'x64')
    binDir = join(fakeHome, '.local', 'bin')
    binPath = join(binDir, 'mergiraf')
    vi.mocked(restoreCache).mockResolvedValue(undefined)
    const fake = createFakeExec(binPath)
    calls = fake.calls
    result = await installMergiraf(fake.exec)
  })

  it('returns the installed binary path', () => {
    expect(result).toEqual(ok(binPath))
  })

  it('marks the binary as executable', async () => {
    const mode = (await stat(binPath)).mode & 0o777
    expect(mode).toBe(0o755)
  })

  it('prepends the bin directory to PATH', () => {
    expect(vi.mocked(addPath).mock.calls).toEqual([[binDir]])
  })

  it('passes the mergiraf installation arguments', () => {
    const url = `https://codeberg.org/mergiraf/mergiraf/releases/download/${MERGIRAF_VERSION}/mergiraf_x86_64-unknown-linux-gnu.tar.gz`
    const root = join(fakeHome, '.local')
    expect(calls).toEqual([
      {
        commandLine: 'bash',
        args: mergirafInstallArgs(url, root, MERGIRAF_VERSION),
      },
    ])
  })

  it('looks up the cache using a version- and platform-scoped key', () => {
    expect(vi.mocked(restoreCache).mock.calls).toEqual([
      [[binPath], `mergiraf-${MERGIRAF_VERSION}-linux-x64`],
    ])
  })

  it('saves the downloaded binary to the cache', () => {
    expect(vi.mocked(saveCache).mock.calls).toEqual([
      [[binPath], `mergiraf-${MERGIRAF_VERSION}-linux-x64`],
    ])
  })
})

describe('installMergiraf with a cache hit', () => {
  let binDir: string
  let binPath: string
  let calls: ExecCall[]
  let result: Result<string, Error>

  beforeEach(async () => {
    stubPlatform('linux', 'x64')
    binDir = join(fakeHome, '.local', 'bin')
    binPath = join(binDir, 'mergiraf')
    await mkdir(binDir, { recursive: true })
    await writeFile(binPath, '')
    vi.mocked(restoreCache).mockResolvedValue(
      `mergiraf-${MERGIRAF_VERSION}-linux-x64`,
    )
    const fake = createFakeExec(binPath)
    calls = fake.calls
    result = await installMergiraf(fake.exec)
  })

  it('returns the installed binary path', () => {
    expect(result).toEqual(ok(binPath))
  })

  it('does not run the download command', () => {
    expect(calls).toEqual([])
  })

  it('does not save to the cache again', () => {
    expect(vi.mocked(saveCache).mock.calls).toEqual([])
  })
})

describe('installMergiraf when restoreCache fails', () => {
  let binDir: string
  let binPath: string
  let calls: ExecCall[]
  let result: Result<string, Error>

  beforeEach(async () => {
    stubPlatform('linux', 'x64')
    binDir = join(fakeHome, '.local', 'bin')
    binPath = join(binDir, 'mergiraf')
    vi.mocked(restoreCache).mockRejectedValue(
      new Error('cache service unavailable'),
    )
    const fake = createFakeExec(binPath)
    calls = fake.calls
    result = await installMergiraf(fake.exec)
  })

  it('passes installation arguments when cache restoration fails', () => {
    const url = `https://codeberg.org/mergiraf/mergiraf/releases/download/${MERGIRAF_VERSION}/mergiraf_x86_64-unknown-linux-gnu.tar.gz`
    const root = join(fakeHome, '.local')
    expect(calls).toEqual([
      {
        commandLine: 'bash',
        args: mergirafInstallArgs(url, root, MERGIRAF_VERSION),
      },
    ])
  })

  it('returns the installed binary path', () => {
    expect(result).toEqual(ok(binPath))
  })

  it('logs a warning naming the cache failure', () => {
    expect(vi.mocked(warning).mock.calls).toEqual([
      [
        'mergiraf: failed to restore cache, falling back to download: cache service unavailable',
      ],
    ])
  })
})

describe('installMergiraf when saveCache fails', () => {
  let binPath: string
  let result: Result<string, Error>

  beforeEach(async () => {
    stubPlatform('linux', 'x64')
    const binDir = join(fakeHome, '.local', 'bin')
    binPath = join(binDir, 'mergiraf')
    vi.mocked(saveCache).mockRejectedValue(new Error('cache upload rejected'))
    const fake = createFakeExec(binPath)
    result = await installMergiraf(fake.exec)
  })

  it('returns the installed binary path', () => {
    expect(result).toEqual(ok(binPath))
  })

  it('logs a warning naming the cache failure', () => {
    expect(vi.mocked(warning).mock.calls).toEqual([
      ['mergiraf: failed to save cache: cache upload rejected'],
    ])
  })
})

describe('installMergiraf on an unsupported platform', () => {
  beforeEach(() => {
    stubPlatform('darwin', 'arm64')
  })

  const run = async (): Promise<string> => {
    const binPath = join(fakeHome, '.local', 'bin', 'mergiraf')
    const { exec } = createFakeExec(binPath)
    const result = await installMergiraf(exec)
    return result.isErr() ? result.error.message : ''
  }

  it('returns an error naming the platform', async () => {
    expect(await run()).toBe(
      'mergiraf: unsupported platform darwin/arm64 (only linux/x64 is supported)',
    )
  })

  it('does not create the bin directory', async () => {
    await run()
    expect(await pathExists(join(fakeHome, '.local', 'bin'))).toBe(false)
  })

  it('does not modify PATH', async () => {
    await run()
    expect(vi.mocked(addPath).mock.calls).toEqual([])
  })
})

describe('mergiraf installation script', () => {
  it('uses the downloaded archive without invoking cargo when extraction succeeds', async () => {
    expect(
      await runDownloadScript({
        name: 'download-succeeds',
        curlFails: false,
        tarFails: false,
        cargoFails: false,
      }),
    ).toEqual({
      status: 0,
      stdout: '',
      curlArgs: [
        '-fsSL',
        '--retry',
        '2',
        '--retry-all-errors',
        '--retry-max-time',
        '180',
        '--connect-timeout',
        '10',
        '--max-time',
        '60',
        '-o',
        '<archive>',
        'https://downloads.example.invalid/archive.tar.gz',
      ],
      tarArgs: ['-xz', '-f', '<archive>', '-C', '<destination>'],
      cargoArgs: null,
      cargoToolchain: null,
      archiveRemoved: true,
      binaryContent: 'archive binary',
    })
  })

  it('falls back to cargo install when download or extraction fails', async () => {
    const results = await Promise.all([
      runDownloadScript({
        name: 'download-fails',
        curlFails: true,
        tarFails: false,
        cargoFails: false,
      }),
      runDownloadScript({
        name: 'extraction-fails',
        curlFails: false,
        tarFails: true,
        cargoFails: false,
      }),
    ])

    expect(results).toEqual([
      {
        status: 0,
        stdout:
          '::warning::mergiraf: release archive download or extraction failed; falling back to cargo install',
        curlArgs: [
          '-fsSL',
          '--retry',
          '2',
          '--retry-all-errors',
          '--retry-max-time',
          '180',
          '--connect-timeout',
          '10',
          '--max-time',
          '60',
          '-o',
          '<archive>',
          'https://downloads.example.invalid/archive.tar.gz',
        ],
        tarArgs: null,
        cargoArgs: [
          'install',
          '--locked',
          '--force',
          '--root',
          '<root>',
          'mergiraf@1.2.3',
        ],
        cargoToolchain: 'stable',
        archiveRemoved: true,
        binaryContent: 'cargo binary',
      },
      {
        status: 0,
        stdout:
          '::warning::mergiraf: release archive download or extraction failed; falling back to cargo install',
        curlArgs: [
          '-fsSL',
          '--retry',
          '2',
          '--retry-all-errors',
          '--retry-max-time',
          '180',
          '--connect-timeout',
          '10',
          '--max-time',
          '60',
          '-o',
          '<archive>',
          'https://downloads.example.invalid/archive.tar.gz',
        ],
        tarArgs: ['-xz', '-f', '<archive>', '-C', '<destination>'],
        cargoArgs: [
          'install',
          '--locked',
          '--force',
          '--root',
          '<root>',
          'mergiraf@1.2.3',
        ],
        cargoToolchain: 'stable',
        archiveRemoved: true,
        binaryContent: 'cargo binary',
      },
    ])
  })

  it('propagates cargo install failures', async () => {
    expect(
      await runDownloadScript({
        name: 'cargo-install-fails',
        curlFails: true,
        tarFails: false,
        cargoFails: true,
      }),
    ).toEqual({
      status: 101,
      stdout:
        '::warning::mergiraf: release archive download or extraction failed; falling back to cargo install',
      curlArgs: [
        '-fsSL',
        '--retry',
        '2',
        '--retry-all-errors',
        '--retry-max-time',
        '180',
        '--connect-timeout',
        '10',
        '--max-time',
        '60',
        '-o',
        '<archive>',
        'https://downloads.example.invalid/archive.tar.gz',
      ],
      tarArgs: null,
      cargoArgs: [
        'install',
        '--locked',
        '--force',
        '--root',
        '<root>',
        'mergiraf@1.2.3',
      ],
      cargoToolchain: 'stable',
      archiveRemoved: true,
      binaryContent: null,
    })
  })
})

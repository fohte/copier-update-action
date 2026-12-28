const DOWNLOAD_SCRIPT =
  'set -euo pipefail; archive=$(mktemp); trap \'rm -f "$archive"\' EXIT; curl -fsSL --retry 5 --retry-all-errors -o "$archive" "$1"; tar -xz -f "$archive" -C "$2"'

export function mergirafDownloadArgs(
  url: string,
  destination: string,
): string[] {
  return ['-c', DOWNLOAD_SCRIPT, 'mergiraf-download', url, destination]
}

const DOWNLOAD_SCRIPT = `set -euo pipefail
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
if curl -fsSL --retry 2 --retry-all-errors --connect-timeout 10 --max-time 60 -o "$archive" "$1" && tar -xz -f "$archive" -C "$2"; then
  :
else
  cargo install --locked --force --root "$3" "mergiraf@\${4#v}"
fi`

export function mergirafDownloadArgs(
  url: string,
  destination: string,
  root: string,
  version: string,
): string[] {
  return [
    '-c',
    DOWNLOAD_SCRIPT,
    'mergiraf-download',
    url,
    destination,
    root,
    version,
  ]
}

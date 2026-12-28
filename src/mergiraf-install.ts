const INSTALL_SCRIPT = `set -euo pipefail
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
if curl -fsSL --retry 2 --retry-all-errors --retry-max-time 180 --connect-timeout 10 --max-time 60 -o "$archive" "$1" && tar -xz -f "$archive" -C "$2/bin"; then
  :
else
  echo "::warning::mergiraf: release archive download or extraction failed; falling back to cargo install"
  RUSTUP_TOOLCHAIN=stable cargo install --locked --force --root "$2" "mergiraf@\${3#v}"
fi`

export function mergirafInstallArgs(
  url: string,
  root: string,
  version: string,
): string[] {
  return ['-c', INSTALL_SCRIPT, 'mergiraf-install', url, root, version]
}

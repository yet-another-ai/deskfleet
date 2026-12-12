#!/usr/bin/env bash
set -euo pipefail

# A mirror can keep sending a few bytes per second without hitting the socket
# timeout. Bound the whole fetch as well, without interrupting dpkg.
options=(-o Acquire::Retries=1 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20)
fetch_packages() {
  timeout -k 10s 2m apt-get "${options[@]}" update --error-on=any &&
    timeout -k 10s 3m apt-get "${options[@]}" install -y --download-only "$@"
}

if ! fetch_packages "$@"; then
  # Bypass the runner's mirror list and refresh stale security indexes after
  # package 404s. Use the Ubuntu archive keyring even on minimal images without
  # a CA bundle. Scope the replacement sources to these apt-get calls.
  echo "Retrying APT downloads once against the Ubuntu archive" >&2
  source /etc/os-release
  case "$(dpkg --print-architecture)" in
    amd64) mirror=archive.ubuntu.com/ubuntu ;;
    arm64) mirror=ports.ubuntu.com/ubuntu-ports ;;
    *) echo "Unsupported Ubuntu architecture" >&2; exit 1 ;;
  esac
  scheme=http
  if [[ -s /etc/ssl/certs/ca-certificates.crt ]]; then scheme=https; fi
  sources=$(mktemp --suffix=.sources)
  trap 'rm -f "$sources"' EXIT
  cat > "$sources" <<EOF
Types: deb
URIs: $scheme://$mirror
Suites: $VERSION_CODENAME $VERSION_CODENAME-updates $VERSION_CODENAME-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
  options+=(-o "Dir::Etc::sourcelist=$sources" -o Dir::Etc::sourceparts=- -o Acquire::http::No-Cache=true)
  fetch_packages "$@"
fi

# Ubuntu 24.04 APT loses the absolute filename of local .debs with --no-download.
# Keep the normal acquisition step for those files and reuse cached dependencies.
install_flags=(-y --no-download)
for package in "$@"; do
  if [[ $package == *.deb ]]; then
    install_flags=(-y)
    break
  fi
done
apt-get "${options[@]}" install "${install_flags[@]}" "$@"

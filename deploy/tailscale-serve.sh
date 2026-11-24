#!/usr/bin/env bash
set -euo pipefail

local_port="${FOTOTECA_PORT:-4880}"
mesh_port="${FOTOTECA_TAILNET_PORT:-8480}"

# Read the node's actual MagicDNS name from the control plane, including custom suffixes.
mesh_host="$(tailscale status --json | jq -er '
  . as $status | (.Self.DNSName // "" | rtrimstr(".")) as $dns |
  (($status.MagicDNSSuffix // $status.CurrentTailnet.MagicDNSSuffix // "") | rtrimstr(".")) as $suffix |
  (if ($dns | contains(".")) then $dns
   elif $suffix != "" and ($status.Self.HostName // "") != "" then
     $status.Self.HostName + "." + $suffix
   else empty end) | select(test("^[A-Za-z0-9.-]+$"))
')"
mesh_url="https://${mesh_host}:${mesh_port}"

if [[ "${1:-}" == "--print-url" ]]; then
  printf '%s\n' "$mesh_url"
  exit 0
fi

tailscale serve --bg --https="$mesh_port" "http://127.0.0.1:${local_port}"
tailscale serve status
printf 'FOTOTECA_PUBLIC_URLS=%s\n' "$mesh_url"

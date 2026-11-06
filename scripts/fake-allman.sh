#!/bin/bash
# Test double for allman (pattern from allman-mac's fake CLI harness). Never touches the network.
# Records each invocation's argv to $FAKE_ALLMAN_LOG when set.
[ -n "${FAKE_ALLMAN_LOG:-}" ] && echo "$*" >> "$FAKE_ALLMAN_LOG"
case "${1:-}" in
  --version) echo "0.7.1" ;;
  listen)
    echo '{"event":"connected","account":"ACoOWNER","timestamp":0}'
    trap 'exit 0' TERM INT
    while :; do sleep 1; done ;;
  sync) echo '{"ok":true,"conversations":0}' ;;
  status) echo '[{"status":"authenticated"}]' ;;
  *) echo "fake-allman: unsupported: $*" >&2; exit 2 ;;
esac

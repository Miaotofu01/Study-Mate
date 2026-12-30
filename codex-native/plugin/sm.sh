#!/bin/sh
# Invoke with sh so a ZIP extraction does not need to preserve executable bits.
set -eu
here=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)
if [ -n "${STUDYMATE_NODE:-}" ]; then
    case "$STUDYMATE_NODE" in
        /*) node_bin=$STUDYMATE_NODE ;;
        *) printf '%s\n' 'STUDYMATE_NODE must be an absolute path.' >&2; exit 1 ;;
    esac
else
    node_bin=node
fi
if ! command -v "$node_bin" >/dev/null 2>&1; then
    printf '%s\n' 'StudyMate requires Node.js 24+. Install Node.js or set STUDYMATE_NODE.' >&2
    exit 1
fi
if [ "$#" -eq 0 ]; then set -- reader; fi
exec "$node_bin" "$here/start.mjs" "$@"

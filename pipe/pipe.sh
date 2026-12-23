#!/usr/bin/env sh
# Tribunl Verdict pipe entrypoint (staging, not published).
# All logic lives in tribunl.js next to this script: in the pipe
# container both sit at /, in a local checkout both sit in pipe/.
# The exit code is the gate: 0 only on a final signed complete in
# fail-closed mode (the default). See README.md.
set -eu
exec node "$(dirname "$0")/tribunl.js"

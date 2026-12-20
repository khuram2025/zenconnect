#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
FLUTTER_VERSION=3.27.4
if ! command -v flutter >/dev/null 2>&1; then
  dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/flutter-$FLUTTER_VERSION"
  [ -x "$dir/bin/flutter" ] || git clone --quiet --depth 1 --branch "$FLUTTER_VERSION" https://github.com/flutter/flutter.git "$dir"
  export PATH="$dir/bin:$PATH"
fi
flutter --version
flutter pub get
dart format --output=none --set-exit-if-changed lib test
dart analyze
flutter test

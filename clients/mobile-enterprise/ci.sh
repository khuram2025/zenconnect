#!/usr/bin/env bash
# ci-ok hook (ci/check-service.sh clients/mobile-enterprise): static checks and tests of the Flutter phone app.
# The Android APK, the iPhone build and the screen renders run in .github/workflows/mobile.yml.
set -euo pipefail
cd "$(dirname "$0")"
FLUTTER_VERSION=3.50.3
if ! command -v flutter >/dev/null 2>&1; then
  dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/flutter-$FLUTTER_VERSION"
  [ -x "$dir/bin/flutter" ] || git clone --quiet --depth 1 --branch "$FLUTTER_VERSION" https://github.com/flutter/flutter.git "$dir"
  export PATH="$dir/bin:$PATH"
fi
flutter --version
flutter pub get
dart format --output=none --set-exit-if-changed --line-length 160 lib test
flutter analyze
flutter test --exclude-tags screenshots

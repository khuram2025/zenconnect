#!/usr/bin/env bash
# ci-ok hook (ci/check-service.sh clients/android): the JVM tests of the SIP stack and API client.
# The APK build, lint and emulator tests run in .github/workflows/android.yml.
set -euo pipefail
cd "$(dirname "$0")"
env -u ANDROID_HOME -u ANDROID_SDK_ROOT ./gradlew --no-daemon --stacktrace :sip:test :core:test

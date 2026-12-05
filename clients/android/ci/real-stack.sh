#!/usr/bin/env bash
# Runs RealStackTest on a booted emulator against the compose stack on this host (CI job
# "android on the real phone system"). The app signs in to the web console as alice@acme.local
# (extension 1001), calls the echo test 9196 over WSS + DTLS-SRTP, then this script calls 1001
# from extension 1000 with SIPp and the app answers.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
apw=$(awk '{for (i=1;i<=NF;i++) if ($i=="alice@acme.local") print $(i+1)}' "$LOGINS" | head -1)
[ -n "$apw" ] || { echo "no alice@acme.local login in $LOGINS" >&2; exit 1; }
ca=$(base64 -w0 "$COMPOSE_DIR/certs/ca.crt")
pw1000=$(jq -r '."acme.local"."1000".password' "$CREDS")

echo "console https://$IP:9443 reachable from the host:"
curl -sf --cacert "$COMPOSE_DIR/certs/ca.crt" "https://$IP:9443/healthz" && echo

cd "$ROOT/clients/android"
adb logcat -c
(adb logcat -v time > app/build/logcat-real.txt 2>&1 &)

./gradlew --no-daemon :app:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=com.zenconnect.android.RealStackTest \
  "-Pandroid.testInstrumentationRunnerArguments.zcServer=https://$IP:9443" \
  -Pandroid.testInstrumentationRunnerArguments.zcEmail=alice@acme.local \
  "-Pandroid.testInstrumentationRunnerArguments.zcPassword=$apw" \
  "-Pandroid.testInstrumentationRunnerArguments.zcCa=$ca" &
test_pid=$!

# Wait for the app to say it's ready, then call it from extension 1000 (SIPp, G.711 pcap, 8 s).
ready=0
for _ in $(seq 1 300); do
  if grep -q ZC_READY_FOR_INCOMING app/build/logcat-real.txt 2>/dev/null; then ready=1; break; fi
  if ! kill -0 "$test_pid" 2>/dev/null; then break; fi
  sleep 1
done
if [ "$ready" = 1 ]; then
  sleep 2
  echo "calling 1001 from 1000 with SIPp"
  sudo timeout 120 "$ROOT/tests/tools/sipp-ordered" "$IP:5060" -nostdin -timeout 90s -timeout_error \
    -sf "$ROOT/tests/sipp/uac_auth.xml" -s 1001 -au 1000 -ap "$pw1000" -key from_user 1000 -key domain acme.local \
    -key pcap /usr/share/sip-tester/g711a.pcap -d 8000 -m 1 -p 25162 -mp 26100 -trace_err || echo "SIPp exit $?"
fi
rc=0
wait "$test_pid" || rc=$?
grep -E "RealStackTest|ZenPhone|ZenTelecom|ZenMedia|ZenSip|AndroidRuntime" app/build/logcat-real.txt | tail -150 || true
exit "$rc"

#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
fixture="${RUNNER_TEMP:-/tmp}/tvbox-device-fixture"
log="${RUNNER_TEMP:-/tmp}/tvbox-device-fixture.log"
(cd "$repo/bridge" && go test -c -o "$fixture")
DYNAMIC_DEVICE_FIXTURE=1 "$fixture" -test.run '^TestAndroidDeviceFixture$' -test.timeout 15m > "$log" 2>&1 &
fixture_pid=$!
trap 'kill "$fixture_pid" 2>/dev/null || true' EXIT
for attempt in $(seq 1 60); do
  if grep -q DEVICE_FIXTURE_READY "$log"; then break; fi
  sleep 1
done
grep -q DEVICE_FIXTURE_READY "$log"
cd "$repo/android"
./gradlew --no-daemon :app:connectedTvLegacyDebugAndroidTest

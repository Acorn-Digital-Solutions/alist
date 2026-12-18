#!/usr/bin/env bash
# Requires the Firebase emulators, an Android emulator, and an Expo
# dev server started with EXPO_PUBLIC_FIREBASE_EMULATOR=true.
# The prepare step replaces only the seeded test account's legacy and
# vault documents in the local Firestore emulator.
# Usage: .maestro/run-migration-test.sh
#        UDID=<device-id> .maestro/run-migration-test.sh
set -euo pipefail

cd "$(dirname "$0")/.."
UDID="${UDID:-emulator-5554}"

node .maestro/migration-test-data.mjs prepare
maestro test --udid "$UDID" .maestro/migration.yml
node .maestro/migration-test-data.mjs verify

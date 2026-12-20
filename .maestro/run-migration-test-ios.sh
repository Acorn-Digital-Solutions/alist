#!/usr/bin/env bash
# Requires a booted iOS simulator with the development build installed,
# the Firebase emulators, and an Expo dev server started with
# EXPO_PUBLIC_FIREBASE_EMULATOR=true.
# The prepare step replaces only the seeded test account's legacy and
# vault documents in the local Firestore emulator.
# Usage: UDID=<simulator-id> .maestro/run-migration-test-ios.sh
set -euo pipefail

cd "$(dirname "$0")/.."
UDID="${UDID:?Set UDID to the iOS simulator UUID (see xcrun simctl list devices booted)}"

node .maestro/migration-test-data.mjs prepare
maestro test --platform ios --udid "$UDID" .maestro/migration.yml
node .maestro/migration-test-data.mjs verify

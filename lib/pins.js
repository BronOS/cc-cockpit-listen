'use strict'
// The recorder's pin: the one place that names its version, URL, size and SHA-256. install.js reads it from here.
//
// The recorder has its own version and release tag (recorder-v<version>), apart from the plugin's: a plugin release
// that changes only JS keeps this pin, so it neither downloads the recorder again nor makes macOS ask for the
// microphone and system audio again (the ad-hoc signature changes with every build, and macOS ties its grants to it).
//
// The zip is recorder/build.sh's dist/listen-recorder-<version>-arm64.zip, uploaded to the GitHub release
// recorder-v<version>. It holds "Listen Recorder.app" at its top level.

const RECORDER_VERSION = '0.2.0'

const RECORDER = Object.freeze({
  version: RECORDER_VERSION,
  url: `https://github.com/BronOS/cc-cockpit-listen/releases/download/recorder-v${RECORDER_VERSION}/listen-recorder-${RECORDER_VERSION}-arm64.zip`,
  // From recorder/build.sh's output for this version (it prints both); a rebuild makes a new zip, so a new pin goes
  // with a new recorder version.
  size: 10803117,
  sha256: 'f49a2d9647076d818d748f4ed4e9b1c2a2810b4d6a6c4e7424e35634872e6a8d',
  app: 'Listen Recorder.app',
  binary: 'Contents/MacOS/listen-recorder',
})

/** True while the pin has not been filled in: no size or no 64-hex SHA-256. */
function isPlaceholder(pin = RECORDER) {
  return !(Number.isSafeInteger(pin.size) && pin.size > 0) || !/^[0-9a-f]{64}$/.test(String(pin.sha256))
}

/** The zip's file name, from its URL. */
function zipName(pin = RECORDER) {
  return decodeURIComponent(new URL(pin.url).pathname.split('/').pop())
}

module.exports = { RECORDER, RECORDER_VERSION, isPlaceholder, zipName }

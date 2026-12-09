# rfproto companion for Android

An open phone-side app that lets an ordinary Android phone, not only a Motorola
or Lenovo one, connect to [rfproto](../README.md) on a Linux PC. The phone pairs
with rfproto's QR code and offers its apps; rfproto opens each app, or a phone
desktop, in its own PC window, with keyboard, mouse and phone audio.

> **Status: untested on a real phone.** The protocol core and the app build are
> tested (see [What is tested](#what-is-tested)). Everything that runs on the
> phone with elevated rights (virtual displays, encoding, input, audio) has only
> been written against the Android sources, never run on a device. Expect bugs,
> and report what you see with your phone model and Android version.

This app is not affiliated with Lenovo or Motorola and does not use their code.
It has only been tested against rfproto, not against the vendor PC software.

## How it works

Each app runs on its own virtual display on the phone, created for that window
and encoded to H.264, the way a Ready For phone does it. It is not a mirror of
the phone's screen: the phone stays usable, and several apps can be open on the
PC at once.

Creating such displays, launching apps on them and injecting input needs more
rights than a normal app has. The app therefore starts a small helper in a
separate process, as the shell user (through [Shizuku](https://shizuku.rikka.app/))
or as the system user (through root). This is the technique
[scrcpy](https://github.com/Genymobile/scrcpy) uses; no code is taken from it.
The helper only talks to the app, over a private socket.

The network protocol is in [core/](core/), a Go package built into the app with
gomobile. It speaks the protocol rfproto speaks, including the pinned TLS
certificate and the pairing key.

## Requirements

- Android 11 or newer (phone audio: Android 12 or newer). ARM64, ARMv7 or x86_64.
- One of:
  - **Shizuku**, running. On Android 11 and newer it can be started on the
    phone itself with wireless debugging; see Shizuku's own guide.
  - **Root** with a `su` that the app may use (Magisk, KernelSU, APatch).
- The phone and the PC on the same trusted network. USB is not supported.
- rfproto running on the PC.

### What each mode can do

| | Shizuku, Android 13+ | Shizuku, Android 11, 12 | Root, Android 13+ | Root, Android 11, 12 |
| --- | --- | --- | --- | --- |
| Apps in their own PC windows | Yes | Yes, but some apps open on the phone instead | Yes | Yes |
| Apps that block screenshots (FLAG_SECURE: banking, some video apps) | Black | Black | Shown | Shown |
| PC windows keep running while the phone is locked | Yes\* | No | Yes\* | No |
| Hardware DRM video (Netflix and similar) | Expect black | Expect black | May still be black | May still be black |

Root mode runs the helper as the system user, which Android trusts to show
protected (non-DRM) content on its own displays. The shell user that Shizuku
provides cannot do that on any version, and Android grants it trusted displays
only from 13 on (checked in the sources up to Android 17). Shizuku started with
root does not help on Android 11 to 13: there, use root mode. Hardware-protected
video is decrypted where the app's own screen cannot be captured at all; no mode
is known to make it visible.

\* Through Android 13's always-unlocked displays, each in its own power group
that the helper keeps awake. Before Android 13, locking the phone pauses the
apps on every display, and the PC windows freeze until it is unlocked. Whether
the power button also turns these displays off was checked only in Android 14's
sources.

## Use

1. Install the APK (from the repository's releases or workflow runs, see
   [Builds on GitHub](#builds-on-github), or [build it](#build)) and open
   **rfproto companion**.
2. On the PC, start rfproto as the [usage guide](../wiki/Usage.md) describes.
   It shows a pairing QR code.
3. In the app, tap **Scan pairing QR** (or **Paste code** with the QR's text).
4. Choose **Shizuku** or **Root**. For Shizuku, allow the app when Shizuku asks.
5. Tap **Connect**. On the first connection rfproto asks you to accept the
   phone. The phone's apps then appear in rfproto.

The app keeps a notification while connected; **Disconnect** there or in the
app ends the session. The phone connects to the addresses in the QR code. If
the PC's address changes, scan a fresh QR code: the phone keeps its pairing.

The phone desktop (rfproto's mobile desktop) is a simple app grid. Its home key
returns to it; the phone's own home screen is not shown on the PC.

## Limitations

- Typing text that a key map cannot express (emoji, other scripts) goes through
  the phone's clipboard, replacing what was there.
- While phone audio plays on the PC, the phone's own speaker is silent.
- Power, app switcher, assistant and similar system keys from the PC are
  ignored, so the PC cannot lock or control the phone itself.
- One PC at a time. Webcam, microphone, file access and screen sharing are not
  implemented, as in rfproto.

## Privacy

The pairing record (PC address, certificate fingerprint and shared key) is kept
in the app's private storage and excluded from backups. The in-app log does not
contain keys or tokens; it does contain app and device names, so check it before
sharing. **Forget PC** deletes the record.

## Build

Needs JDK 17 or newer, Gradle 8.14 or newer, Go 1.24 or newer and the Android
SDK with platform 36 and NDK 28.2.13676358. No Gradle wrapper is included.

```sh
cd android
echo "sdk.dir=$ANDROID_HOME" > local.properties
gradle assembleDebug          # app/build/outputs/apk/debug/app-debug.apk
gradle lintDebug testDebugUnitTest
```

The build runs [core/bind.sh](core/bind.sh), which builds the Go core with the
gomobile version pinned in `core/go.mod`. To reuse a core built elsewhere, pass
`-Prfphone.aar=/path/to/rfphone.aar`.

Core tests, including an end-to-end test against a real rfproto binary (it
needs `ffmpeg` with libx264 and libopus):

```sh
cd android/core
go test ./...
RFPROTO_BIN=/path/to/rfproto go test -run TestRfprotoEndToEnd -v .
```

### Builds on GitHub

The *Android companion* workflow builds the app for every push to
`android-testing` and every pull request. Each run keeps the APK as an artifact
named `rfproto-companion-debug` (a zip; downloading it needs a GitHub sign-in).

That debug APK is signed with a key made for that one run, so Android refuses
to install a later build over it: you would have to uninstall first, which
forgets the pairing. For builds that update each other, give the workflow a
stable key once:

```sh
keytool -genkeypair -keystore rfproto-release.jks -alias rfproto \
  -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 rfproto-release.jks
```

Add these repository secrets (Settings, Secrets and variables, Actions):
`ANDROID_KEYSTORE_BASE64` (the base64 text), `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS` (`rfproto`) and `ANDROID_KEY_PASSWORD` (the same password:
keytool's default PKCS12 keystores use one password for both). Runs on pushes
then also keep `rfproto-companion-release`, signed with that key; pull requests
never get it. Keep the `.jks` file and its password private and backed up,
outside the repository: without them, an update needs an uninstall again.

Pushing a tag named `android-v` and a version publishes a GitHub pre-release
with the APKs attached, once all checks pass:

```sh
git tag android-v0.1.0
git push origin android-v0.1.0
```

## What is tested

- The Go core: unit tests, and an end-to-end test in which the core, standing in
  for a phone, pairs with a real rfproto, lists apps, streams H.264 video and
  Opus audio that rfproto decodes, and reconnects.
- The app: it builds, passes Android lint and its unit tests (the helper's
  message framing and input validation), and [tools/linkcheck.py](tools/linkcheck.py)
  confirms that every class its code calls exists in the APK or in Android.
  That check was added after the QR scanner crashed on first use for lack of a
  library it needs.
- Not tested: anything on a phone or emulator. That includes Shizuku and root
  start-up, virtual displays, the encoder, input, audio capture and DRM
  behavior. The table above describes what the Android sources say should
  happen, not observed results.

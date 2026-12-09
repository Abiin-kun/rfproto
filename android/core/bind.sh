#!/bin/sh
# Builds rfphone.aar (the Go core as an Android library) with the gomobile and
# gobind versions pinned in go.mod. Needs Go 1.24+, ANDROID_HOME and
# ANDROID_NDK_HOME. Usage: bind.sh OUTPUT.aar
set -eu
out=$1
case $out in /*) ;; *) out=$PWD/$out ;; esac
mkdir -p "$(dirname "$out")"
cd "$(dirname "$0")"
bin=$(mktemp -d)
trap 'rm -rf "$bin"' EXIT
go build -o "$bin/" golang.org/x/mobile/cmd/gomobile golang.org/x/mobile/cmd/gobind
# -checklinkname=0: github.com/wlynxg/anet links to net.zoneCache to list
# network interfaces on Android 11+, which Go 1.23+ refuses by default.
PATH="$bin:$PATH" gomobile bind -target=android/arm64,android/arm,android/amd64 \
	-androidapi 30 -ldflags=-checklinkname=0 -o "$out" .

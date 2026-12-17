#!/bin/bash
# Builds Yandex Music Remote.app into dist/, which the extension's package carries and installs
# from: the release build of the Swift package for Apple silicon, its resources, the icon and an
# Info.plist with the extension's version, which the extension compares with its own to offer an
# update.
#   bash scripts/build-app.sh [--personal] [--standalone]
# --personal builds the author's own variant (the PERSONAL condition in the code), which is
# installed locally and never released. --standalone also puts in the player service compiled
# with Bun (it needs bun), so the app plays without VS Code; the extension's copy goes without it
# and plays through the extension's service.
set -euo pipefail
cd "$(dirname "$0")/.."

NAME="Yandex Music Remote"
EXE=YandexMusicRemote
VERSION=$(sed -nE 's/^  "version": "([^"]+)".*/\1/p' ../package.json)
FLAGS=(-c release --arch arm64)
STANDALONE=false
for arg in "$@"; do
    case "$arg" in
        --personal) FLAGS+=(-Xswiftc -DPERSONAL) ;;
        --standalone) STANDALONE=true ;;
        *) echo "unknown option $arg" >&2; exit 1 ;;
    esac
done

swift build "${FLAGS[@]}" --product "$EXE"
BIN=$(swift build "${FLAGS[@]}" --show-bin-path)

APP="dist/$NAME.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN/$EXE" "$APP/Contents/MacOS/$EXE"
if $STANDALONE; then
    # The app's own player service, for when no VS Code window runs one: the extension's service
    # with the Bun runtime in one executable, and the AVPlayer helper it plays through. Bun leaves a
    # copy of its runtime in the folder it compiles in, so it compiles in a folder then removed.
    WORK=$(mktemp -d)
    SOURCE="$(cd .. && pwd)/src/service.ts"
    (cd "$WORK" && bun build --compile --minify "$SOURCE" --outfile service >/dev/null)
    mv "$WORK/service" "$APP/Contents/MacOS/yandex-music-service"
    rm -rf "$WORK"
    cp ../helper/avplayer.js "$APP/Contents/Resources/avplayer.js"
fi
cp -R Sources/$EXE/Resources/. "$APP/Contents/Resources/"
cp build/icon.icns "$APP/Contents/Resources/icon.icns"
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleName</key><string>$NAME</string>
	<key>CFBundleDisplayName</key><string>$NAME</string>
	<key>CFBundleIdentifier</key><string>net.entro.yandex-music-remote</string>
	<key>CFBundleExecutable</key><string>$EXE</string>
	<key>CFBundleIconFile</key><string>icon</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleShortVersionString</key><string>$VERSION</string>
	<key>CFBundleVersion</key><string>$VERSION</string>
	<key>LSMinimumSystemVersion</key><string>14.0</string>
	<key>LSApplicationCategoryType</key><string>public.app-category.music</string>
	<key>NSHighResolutionCapable</key><true/>
	<key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
EOF
if $STANDALONE; then
    codesign --force --sign - "$APP/Contents/MacOS/yandex-music-service" >/dev/null
fi
codesign --force --sign - "$APP" >/dev/null
echo "built $APP ($VERSION)"

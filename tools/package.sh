#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)-$(uname -m)" == Darwin-arm64 ]] || { echo 'Build on Apple Silicon.' >&2; exit 1; }
version=$(node -p "require('./package.json').version")
[[ "$(node -p "process.arch")" == arm64 ]]
out=${LIPA_DIST_DIR:-"$PWD/dist"}
mkdir -p vendor "$out"
if [[ ! -x vendor/rclone ]]; then
  url="https://downloads.rclone.org/v1.76.1/rclone-v1.76.1-osx-arm64.zip"
  curl -fsSL --retry 3 "$url" -o vendor/rclone.zip
  echo 'f8a11796fca19cf93e8f2ea9975c63ce976b48975af3f3ccf734441479eac292  vendor/rclone.zip' | shasum -a 256 -c -
  unzip -p vendor/rclone.zip 'rclone-v1.76.1-osx-arm64/rclone' > vendor/rclone
  chmod +x vendor/rclone
fi
echo '51a57a38e5f45fab1ab3e0b90f97674b3d66180719bc89018ace9b99d78761f5  vendor/rclone' | shasum -a 256 -c -
cargo build --manifest-path src-tauri/Cargo.toml --release --locked
stage=$(mktemp -d "$out/.build.XXXXXXXX")
app="$stage/Lipa Drive.app"
res="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$res"
target_dir=$(cargo metadata --manifest-path src-tauri/Cargo.toml --no-deps --format-version 1 | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).target_directory")
cp "$target_dir/release/lipa-drive" "$app/Contents/MacOS/lipa-drive"
cp -R service node_modules "$res/"
cp vendor/rclone art/lipa.icns art/RCLONE-LICENSE LICENSE "$res/"
node_path=$(node -p 'process.execPath')
cp "$node_path" "$res/node"
node_license="$(dirname "$node_path")/../LICENSE"
if [[ -f "$node_license" ]]; then cp "$node_license" "$res/NODE-LICENSE"; else
  curl -fsSL "https://raw.githubusercontent.com/nodejs/node/$(node -v)/LICENSE" -o "$res/NODE-LICENSE"
fi
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>lipa-drive</string>
<key>CFBundleName</key><string>Lipa Drive</string>
<key>CFBundleDisplayName</key><string>Lipa Drive</string>
<key>CFBundleIdentifier</key><string>local.lipa.drive</string>
<key>CFBundleIconFile</key><string>lipa.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$version</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
codesign --force -s - "$res/node"
codesign --force -s - "$res/rclone"
codesign --force -s - "$app"
codesign --verify --deep --strict "$app"
archive="Lipa-Drive-$version-arm64.zip"
ditto -c -k --keepParent "$app" "$stage/$archive"
if [[ -d "$out/Lipa Drive.app" ]]; then mv "$out/Lipa Drive.app" "$stage/previous.app"; fi
mv "$app" "$out/"
mv "$stage/$archive" "$out/"
(cd "$out" && shasum -a 256 "$archive" > "$archive.sha256")
echo "Built $out/$archive"

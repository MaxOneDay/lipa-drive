# Lipa Drive for macOS

Lipa Drive mounts a private Telegram channel as a folder in Finder. This is an independent, experimental Telegram API client for Apple Silicon. The current UI is in Russian.

**Use disposable copies only.** Local proxy tests and a real macOS mount with a simulated Telegram backend pass. A small upload to a real account succeeded over a system VPN. Testing an external proxy without a VPN is still pending. Finder metadata, including `.DS_Store` and `._*`, stays on this Mac. This is a single-writer preview.

## Following a transfer in 0.2.0

Keep the volume mounted after Finder finishes copying. **Мой диск** shows the local queue, the upload and the catalog commit separately. Percentages estimate transferred bytes based on acknowledged parts. A retry starts a new attempt. If the queue cannot be checked, use **Проверить ещё раз**. Disconnect through the app after the catalog is confirmed.

**История** keeps up to 50 confirmed events on this Mac. Select a current file to reveal it in Finder or jump to its message in the installed Telegram client. Multipart files link to their first part. Clearing history preserves the files. Replacing a file can leave earlier attachments in the channel even after you remove the current version.

## Setup

Build from a checkout with Apple Command Line Tools, Rust stable and the official arm64 Node.js distribution. Run `npm ci --ignore-scripts`, `npm test` and `npm run build`. Optionally run `LIPA_TEST_MOUNT=1 npm test` for the local mount exercise. Open `dist/Lipa Drive.app`. Local ad hoc signing does not include Apple notarization.

1. Open **Подключение** (Connection) if you need a SOCKS5 proxy or an MTProxy with a supported secret. Enter your own trusted endpoint, then click **Проверить** (Test) and **Сохранить** (Save). Automatic mode attempts a direct connection first. Select **Только прокси** to prevent direct fallback. The app does not change your system VPN.
2. Register your API credentials at [my.telegram.org](https://my.telegram.org/apps) and enter them in the desktop app. Sign in by QR or phone. An account session grants Telegram client access. Keep secrets and QR codes private.
3. A private channel named Lipa Drive holds file blocks and catalogs. Enable optional encryption under **Настройки** before adding sensitive content. Keep a second copy, including the encryption password. Names, file sizes, the catalog and local write cache are outside the file encryption boundary.
4. Copy a test file into `~/Lipa Drive`. Wait for pending uploads and catalog sync. Reconnect, read back and compare the file before relying on any transfer.

New unencrypted uploads retain the original filename. Files over 24 MiB are split into numbered parts. **Настройки → Добавить подписи** adds captions to eligible legacy attachments without re-uploading them. Encrypted blocks keep neutral names.

As of 0.1.2, deleting the last reference in Finder removes the corresponding data messages after the new catalog is saved. Failures are retried from a local queue. Old catalogs retain metadata but cannot restore removed content. Do not edit the channel manually. The [Telegram API terms](https://core.telegram.org/api/terms) apply. This software is unaffiliated with Telegram.

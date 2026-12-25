# ESP32 call gateway

iPhone ⇄ Bluetooth hands-free (HFP) ⇄ ESP32 ⇄ USB serial, 921600 baud ⇄ web app ⇄ headset on the PC

- `firmware/`: ESP-IDF 5.5.7 project for the original ESP32. Build with `idf.py build`.
- `web/`: the web app. After the firmware, run `npm install && npm run build`; the result is `web/dist/`.
- `windows/`: the launcher. It serves the app on localhost and installs the CP210x driver.

Tests: `npm test` in `web/`. `node test/browser.mjs <url> <screenshot dir>` drives the built app with a simulated ESP32.
`node test/flash.mjs <url> <qemu-system-xtensa> <screenshot dir>` installs the firmware on an emulated ESP32.
`node test/update.mjs <pwsh> <screenshot dir>` updates an installed copy from a zip. Raise `version` in `web/package.json` for every release, or the app will not offer it.
The frame format is described in `firmware/main/proto.h`.

A push to `main` builds, tests and publishes everything (`.github/workflows/release.yml`). Raise `PROJECT_VER` in `firmware/CMakeLists.txt` whenever the firmware changes, so the app offers the new one.

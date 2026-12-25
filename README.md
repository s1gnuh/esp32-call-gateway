# ESP32 call gateway

Record phone calls from an iPhone on a computer. The ESP32 acts as a Bluetooth headset for the phone, and a web app plays, answers and records the calls.

**App: https://s1gnuh.github.io/esp32-call-gateway/** (Chrome or Edge on a computer)

1. Plug in an original ESP32 (such as WROOM-32; the S3 and C3 have no Bluetooth Classic) and click **Chọn cổng USB**.
2. A new board needs the firmware once: click **Cài firmware** and hold the BOOT button until the progress bar moves. The app skips this step from then on.
3. Open Settings > Bluetooth on the iPhone and pick it in the **Điện thoại** list. Paired phones stay in the list: click one to switch to it.

Recordings stay in the browser. Tell the other person that the call is being recorded.

## How it works

iPhone ⇄ Bluetooth hands-free (HFP) ⇄ ESP32 ⇄ USB serial, 921600 baud ⇄ web app ⇄ headset on the PC

- `firmware/`: ESP-IDF 5.5.7 project for the original ESP32. Build with `idf.py build`.
- `web/`: the web app. After the firmware, run `npm install && npm run build`; the result is `web/dist/`.
- `windows/`: the launcher. It serves the app on localhost and installs the CP210x driver.

Tests: `npm test` in `web/`. `node test/browser.mjs <url> <screenshot dir>` drives the built app with a simulated ESP32.
`node test/flash.mjs <url> <qemu-system-xtensa> <screenshot dir>` installs the firmware on an emulated ESP32.
`node test/update.mjs <pwsh> <screenshot dir>` updates an installed copy from a zip. Raise `version` in `web/package.json` for every release, or the app will not offer it.
The frame format is described in `firmware/main/proto.h`.

A push to `main` builds, tests and publishes everything (`.github/workflows/release.yml`). Raise `PROJECT_VER` in `firmware/CMakeLists.txt` whenever the firmware changes, so the app offers the new one.

## Contributors

- [@s1gnuh](https://github.com/s1gnuh)

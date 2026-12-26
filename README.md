# ESP32 Call Gateway

[![release](https://github.com/s1gnuh/esp32-call-gateway/actions/workflows/release.yml/badge.svg)](https://github.com/s1gnuh/esp32-call-gateway/actions/workflows/release.yml)

Nghe, gọi và ghi âm cuộc gọi điện thoại trên máy tính. ESP32 đóng vai một tai nghe Bluetooth của điện thoại, còn web app điều khiển cuộc gọi và lưu bản ghi ngay trong trình duyệt.

**Mở app:** [GitHub Pages](https://s1gnuh.github.io/esp32-call-gateway/) hoặc [Vercel](https://esp32-call-gateway.vercel.app/) (Chrome hoặc Edge trên máy tính)

> **Trạng thái:** đang thử nghiệm. Giao diện, giao thức và việc nạp firmware đã được kiểm thử bằng mô phỏng. Trên phần cứng thật, việc nạp firmware và ghép đôi đã chạy được; âm thanh cuộc gọi, bản ghi, lọc tiếng ồn và quay số chưa được xác nhận.

<p>
  <img src="docs/images/man-hinh-chinh.png" alt="Bàn phím gọi và danh sách điện thoại" width="400">
  <img src="docs/images/dang-goi.png" alt="Đang gọi và đang ghi âm" width="400">
</p>

*Ảnh chụp từ bản mô phỏng, với tên và số điện thoại mẫu.*

## Mục lục

- [Tính năng](#tính-năng)
- [Cần chuẩn bị](#cần-chuẩn-bị)
- [Bắt đầu nhanh](#bắt-đầu-nhanh)
- [Hướng dẫn sử dụng](#hướng-dẫn-sử-dụng)
- [Xử lý sự cố](#xử-lý-sự-cố)
- [Cách hoạt động](#cách-hoạt-động)
- [Phát triển](#phát-triển)
- [Phát hành](#phát-hành)
- [Quyền riêng tư và pháp lý](#quyền-riêng-tư-và-pháp-lý)

## Tính năng

- **Điện thoại:** tự quét máy ở gần, ghép đôi ngay trên trang, chuyển giữa các máy đã ghép bằng một lần bấm.
- **Cuộc gọi:** nghe, từ chối, kết thúc, quay số, bấm phím DTMF, dùng được cả bàn phím máy tính.
- **Âm thanh:** nói và nghe bằng tai nghe cắm vào máy tính, kéo âm thanh về máy tính khi nó đang ở điện thoại.
- **Ghi âm:** tự động hoặc bấm tay, xuất tệp WAV mono 16 kHz có tiếng của cả hai bên.
- **Lọc tiếng ồn:** lọc tiếng quạt, xe cộ, gõ phím ở cả giọng khách và giọng người dùng, ngay trên máy tính. Bản gốc vẫn được giữ.
- **Firmware:** nạp bản mới nhất cho ESP32 ngay trên trang, không cần cài công cụ lập trình.
- **Giao diện:** radar cường độ tín hiệu, sóng âm trực tiếp, chế độ sáng và tối.

## Cần chuẩn bị

| Thứ | Yêu cầu |
| --- | --- |
| Board | **ESP32 đời gốc** (ví dụ WROOM-32, WROVER), flash 4 MB trở lên. Các dòng S2, S3, C3, C6 không có Bluetooth Classic nên không dùng được. |
| Cáp | Cáp USB có truyền dữ liệu (nhiều cáp chỉ sạc). |
| Máy tính | Chrome hoặc Edge bản máy tính, vì app cần Web Serial. |
| Driver | CP210x hoặc CH340, tùy chip USB trên board. |
| Âm thanh | Tai nghe có micro cắm vào máy tính. |
| Điện thoại | Hỗ trợ Bluetooth rảnh tay (HFP), ví dụ iPhone. |

## Bắt đầu nhanh

1. Cắm ESP32 vào máy tính, mở app rồi bấm **Chọn cổng USB**. Cho phép trang dùng micro.
2. Nếu ESP32 chưa có firmware, bấm **Nạp bản mới nhất** và giữ nút **BOOT** trên board đến khi thanh tiến trình chạy. Mỗi board chỉ cần làm một lần.
3. Trên iPhone, mở **Cài đặt > Bluetooth** và để nguyên màn hình đó.
4. Khi điện thoại hiện trong mục **Điện thoại**, bấm vào tên máy, so mã rồi chọn **Ghép đôi** trên điện thoại.

Sau đó bạn gọi từ bàn phím trên trang, hoặc gọi và nhận trên điện thoại như bình thường.

## Hướng dẫn sử dụng

### Điện thoại

- Khi chưa nối máy nào, app tự quét theo chu kỳ. Đang nối một máy thì bấm **Tìm máy ở gần**, kết nối hiện tại vẫn giữ.
- Máy đã ghép luôn có trong danh sách. Bấm vào để chuyển sang máy đó. Trong lúc đang gọi, việc chuyển máy bị khóa.
- **Quên** (bấm hai lần) xóa một máy khỏi ESP32. Để ghép lại, hãy chọn "Quên thiết bị này" trên điện thoại trước.
- Trên radar, chấm càng gần tâm thì tín hiệu càng mạnh. Bluetooth không cho biết hướng, nên vị trí quanh vòng tròn không có ý nghĩa.

### Cuộc gọi

- Nhập số rồi bấm **Gọi**. Giữ phím **0** để nhập `+`. Bấm **Gọi** khi ô số trống để lấy lại số vừa gọi.
- Trong cuộc gọi, bàn phím gửi âm DTMF (dùng cho tổng đài tự động).
- Nếu tiếng còn ở điện thoại, bấm **Chuyển âm thanh về máy tính**, hoặc chọn "ESP32 Call Gateway" ở nút âm thanh trên điện thoại.

### Ghi âm

- Mặc định app tự ghi khi cuộc gọi được kết nối. Tắt công tắc trong mục **Tai nghe** nếu muốn tự bấm **Ghi âm**.
- Chỉ ghi được khi âm thanh cuộc gọi đang đi qua máy tính.
- Bản ghi nằm trong mục **Bản ghi**: nghe lại, tải về hoặc xóa.
- Bản ghi được lưu trong trình duyệt và **riêng cho từng địa chỉ web**. Xóa dữ liệu trình duyệt sẽ mất bản ghi, nên hãy tải về những bản cần giữ.

### Lọc tiếng ồn

Công tắc **Lọc tiếng ồn xung quanh** trong mục **Tai nghe** bật sẵn. Khi bật:

- Tai nghe phát giọng khách đã lọc, và đầu dây bên kia nghe giọng bạn đã lọc.
- **Nghe lại** và **Tải về** dùng bản đã lọc (tên tệp tải về có đuôi `-da-loc`).

Tắt công tắc để nghe hoặc tải bản gốc của cùng bản ghi. Mỗi bản ghi lưu cả hai bản, tốn khoảng 350 MB cho một giờ gọi.

Bộ lọc là [RNNoise](https://github.com/xiph/rnnoise), chạy trong trình duyệt nên âm thanh không rời khỏi máy. Nó bỏ tiếng ồn, **không** bỏ được giọng người khác đang nói gần đó, và giảm rất ít tiếng ù trầm đều. Với văn phòng nhiều người gọi cùng lúc, nên dùng tai nghe có micro khử ồn đặt sát miệng.

### Nạp firmware

Nút **Nạp bản mới nhất** luôn lấy bản đã phát hành gần nhất. Mục này tự ẩn khi board đang cắm đã có bản mới nhất, và hiện lại khi có bản mới hơn.

Việc nạp sẽ thay chương trình đang có trên ESP32. Danh sách máy đã ghép được giữ lại khi cập nhật từ trang web.

## Xử lý sự cố

| Hiện tượng | Cách xử lý |
| --- | --- |
| Danh sách cổng USB trống | Đổi cáp USB. Cài driver CP210x trong Windows Update > Advanced options > Optional updates, hoặc driver CH340 từ [wch-ic.com](https://www.wch-ic.com/). |
| Không mở được cổng USB | Đóng Arduino IDE, PlatformIO, cửa sổ Start.bat và các tab app khác đang giữ cổng. |
| Không vào được chế độ nạp | Giữ nút BOOT (IO0) từ lúc bấm nạp đến khi thanh tiến trình chạy. |
| Nạp xong nhưng ESP32 không phản hồi | Bấm nút EN/RST, hoặc rút cáp ra cắm lại. |
| Không thấy điện thoại | Kiểm tra ESP32 đang chạy firmware 0.3.0 trở lên. Mở Cài đặt > Bluetooth trên điện thoại và để nguyên khoảng 15 giây. |
| Ghép đôi không thành công | Trên điện thoại, quên "ESP32 Call Gateway" nếu đã có, rồi bấm ghép lại. |
| Không nghe hoặc không nói được | Cho phép trang dùng micro và chọn đúng thiết bị trong mục **Tai nghe**. |

Mục **Nhật ký kỹ thuật** ở cuối trang ghi lại thông báo của ESP32 và số gói âm thanh bị mất. Hãy gửi kèm phần này khi báo lỗi.

## Cách hoạt động

```mermaid
flowchart LR
  P["iPhone"] <-- "Bluetooth HFP<br/>mSBC 16 kHz / CVSD 8 kHz" --> E["ESP32<br/>(tai nghe rảnh tay)"]
  E <-- "USB serial<br/>921600 baud" --> W["Web app<br/>Chrome / Edge"]
  W <--> H["Tai nghe<br/>trên máy tính"]
  W --> R[("Bản ghi<br/>IndexedDB")]
```

Tai nghe cắm vào máy tính chứ không nối với ESP32, vì ESP-IDF không cho ESP32 chạy cùng lúc vai trò tai nghe (cho điện thoại) và nguồn phát (cho tai nghe Bluetooth).

### Giao thức USB

Mỗi khung: `A5 5A | type | seq | len (LE16) | payload | crc (LE16)`. CRC là CRC-16/CCITT-FALSE tính từ `type` đến hết `payload`, payload tối đa 1024 byte. Định nghĩa nằm ở [`firmware/main/proto.h`](firmware/main/proto.h) và [`web/src/protocol.js`](web/src/protocol.js).

| Type | Hướng | Nội dung |
| --- | --- | --- |
| `0x01` STATUS | ESP32 → máy tính | JSON trạng thái, gửi mỗi giây và khi có thay đổi |
| `0x02` AUDIO_RX | ESP32 → máy tính | Tần số (kHz, 1 byte) và PCM s16le của đầu dây bên kia |
| `0x03` LOG | ESP32 → máy tính | Nhật ký dạng chữ |
| `0x04` DEVICE | ESP32 → máy tính | Máy tìm thấy: địa chỉ, loại thiết bị, RSSI, tên |
| `0x10` COMMAND | máy tính → ESP32 | Lệnh dạng chữ |
| `0x11` AUDIO_TX | máy tính → ESP32 | Tần số và PCM s16le từ micro |

Các lệnh: `status`, `scan`, `phones`, `connect <địa chỉ>`, `pair`, `forget`, `forget <địa chỉ>`, `answer`, `hangup`, `audio on`, `audio off`, `dial <số>`, `dtmf <phím>`. Địa chỉ Bluetooth viết liền 12 ký tự hex thường.

## Phát triển

```
firmware/    Chương trình cho ESP32 (ESP-IDF 5.5.7)
web/src/     Web app
web/static/  Trang, giao diện và biểu tượng
web/test/    Kiểm thử
windows/     Trình chạy ngoại tuyến cho Windows
```

### Build

Cần [ESP-IDF 5.5.7](https://docs.espressif.com/projects/esp-idf/en/v5.5.7/esp32/get-started/) và Node.js 22.

```sh
cd firmware
idf.py build              # idf.py -p <cổng> flash để nạp thẳng từ máy phát triển

cd ../web
npm ci
npm run build             # kết quả ở web/dist/
python3 -m http.server 8080 --bind 127.0.0.1 --directory dist/app
```

Mở `http://127.0.0.1:8080`.

### Kiểm thử

Chạy trong thư mục `web/`. Các kiểm thử trình duyệt cần Google Chrome tại `/usr/bin/google-chrome` (Linux).

| Lệnh | Kiểm tra |
| --- | --- |
| `npm test` | Giao thức (đối chiếu với bộ đọc C của firmware, cần `gcc`), xử lý âm thanh và bộ lọc tiếng ồn |
| `node test/browser.mjs <url> <thư mục ảnh>` | Toàn bộ giao diện với ESP32 giả lập |
| `node test/offline.mjs <url>` | Nút nạp vẫn chạy khi mất máy chủ |
| `node test/flash.mjs <url> <qemu-system-xtensa> <thư mục ảnh>` | Nạp firmware vào ESP32 giả lập bằng [QEMU của Espressif](https://github.com/espressif/qemu) |
| `node test/update.mjs <pwsh> <thư mục ảnh>` | Cập nhật bản ngoại tuyến từ tệp zip |

### Bản ngoại tuyến cho Windows

`npm run build` tạo `web/dist/` kèm `Start.bat`. Tệp này phục vụ app tại `localhost:8765` và có nút cài driver CP210x từ Windows Update. Cách dùng nằm trong [`windows/HUONG-DAN.txt`](windows/HUONG-DAN.txt).

## Phát hành

Mỗi lần push lên `main`:

- **GitHub Actions** ([`release.yml`](.github/workflows/release.yml)) build firmware và web app, chạy `npm test` và kiểm thử trình duyệt, rồi đăng lên GitHub Pages.
- **Vercel** ([`vercel.json`](vercel.json)) chỉ build web app và lấy firmware từ GitHub Pages, vì vậy GitHub Pages cần luôn bật.

Trang web đang mở sẽ tự tải bản mới khi không có việc gì đang diễn ra. Khi sửa firmware, hãy tăng `PROJECT_VER` trong [`firmware/CMakeLists.txt`](firmware/CMakeLists.txt) để app mời người dùng cập nhật.

## Quyền riêng tư và pháp lý

- Bản ghi ở lại trong trình duyệt của bạn, app không gửi chúng đi đâu.
- Hãy báo cho người ở đầu dây bên kia biết cuộc gọi được ghi âm, và tuân thủ pháp luật nơi bạn sử dụng.
- Khi chưa ghép máy nào, ESP32 luôn cho phép tìm thấy để có thể ghép từ điện thoại.

## Thành phần bên thứ ba

[ESP-IDF](https://github.com/espressif/esp-idf) (Apache-2.0), [esptool-js](https://github.com/espressif/esptool-js) (Apache-2.0), [esbuild](https://github.com/evanw/esbuild) (MIT), [RNNoise](https://github.com/xiph/rnnoise) (BSD-3-Clause) qua [rnnoise-wasm](https://github.com/jitsi/rnnoise-wasm) (Apache-2.0), biểu tượng [Lucide](https://lucide.dev/) (ISC).

Dự án chưa kèm tệp `LICENSE`.

## Người đóng góp

- [@s1gnuh](https://github.com/s1gnuh)

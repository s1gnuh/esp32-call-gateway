// Framing shared by the firmware and the web app (web/src/protocol.js).
//
//   A5 5A | type | seq | len (LE16) | payload[len] | crc (LE16)
//
// The CRC is CRC-16/CCITT-FALSE over type..payload.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define PROTO_MAX_PAYLOAD 1024
#define PROTO_OVERHEAD 8

enum {
    FRAME_STATUS = 0x01,    // ESP32 -> PC, JSON
    FRAME_AUDIO_RX = 0x02,  // ESP32 -> PC, rate in kHz (1 byte) + PCM s16le, far end
    FRAME_LOG = 0x03,       // ESP32 -> PC, text
    FRAME_DEVICE = 0x04,    // ESP32 -> PC, a nearby device: address (6 bytes), major device class (0xFF: not
                            // known yet), RSSI (s8, 0: not known yet), UTF-8 name (may be empty)
    FRAME_COMMAND = 0x10,   // PC -> ESP32, text, for example "dial 0901234567"
    FRAME_AUDIO_TX = 0x11,  // PC -> ESP32, rate in kHz (1 byte) + PCM s16le, microphone
};

typedef void (*proto_frame_cb_t)(uint8_t type, uint8_t seq, const uint8_t *payload, size_t len);

typedef struct {
    uint8_t buf[PROTO_MAX_PAYLOAD + PROTO_OVERHEAD];
    size_t have;
    uint32_t crc_errors;
    proto_frame_cb_t on_frame;
} proto_parser_t;

uint16_t proto_crc16(uint16_t crc, const uint8_t *data, size_t len);

// Writes a whole frame to out (len + PROTO_OVERHEAD bytes). Returns its size, or 0 if too large.
size_t proto_encode(uint8_t *out, size_t out_size, uint8_t type, uint8_t seq,
                    const uint8_t *payload, size_t len);

void proto_feed(proto_parser_t *p, const uint8_t *data, size_t len);

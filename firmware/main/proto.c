#include "proto.h"

#include <string.h>

#define SYNC0 0xA5
#define SYNC1 0x5A

uint16_t proto_crc16(uint16_t crc, const uint8_t *data, size_t len)
{
    while (len--) {
        crc ^= (uint16_t)(*data++) << 8;
        for (int i = 0; i < 8; i++) {
            crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
        }
    }
    return crc;
}

size_t proto_encode(uint8_t *out, size_t out_size, uint8_t type, uint8_t seq,
                    const uint8_t *payload, size_t len)
{
    if (len > PROTO_MAX_PAYLOAD || out_size < len + PROTO_OVERHEAD) {
        return 0;
    }
    out[0] = SYNC0;
    out[1] = SYNC1;
    out[2] = type;
    out[3] = seq;
    out[4] = len & 0xFF;
    out[5] = len >> 8;
    memcpy(out + 6, payload, len);
    uint16_t crc = proto_crc16(0xFFFF, out + 2, len + 4);
    out[6 + len] = crc & 0xFF;
    out[7 + len] = crc >> 8;
    return len + PROTO_OVERHEAD;
}

// Drops n bytes from the front, then everything up to the next possible sync.
static void resync(proto_parser_t *p, size_t n)
{
    while (n < p->have &&
           !(p->buf[n] == SYNC0 && (n + 1 == p->have || p->buf[n + 1] == SYNC1))) {
        n++;
    }
    p->have -= n;
    memmove(p->buf, p->buf + n, p->have);
}

static void parse(proto_parser_t *p)
{
    while (p->have >= 2) {
        if (p->buf[0] != SYNC0 || p->buf[1] != SYNC1) {
            resync(p, 1);
            continue;
        }
        if (p->have < 6) {
            return;
        }
        size_t len = p->buf[4] | (p->buf[5] << 8);
        if (len > PROTO_MAX_PAYLOAD) {
            resync(p, 1);
            continue;
        }
        size_t total = len + PROTO_OVERHEAD;
        if (p->have < total) {
            return;
        }
        uint16_t want = p->buf[6 + len] | (p->buf[7 + len] << 8);
        if (proto_crc16(0xFFFF, p->buf + 2, len + 4) != want) {
            p->crc_errors++;
            resync(p, 1);
            continue;
        }
        p->on_frame(p->buf[2], p->buf[3], p->buf + 6, len);
        p->have -= total;
        memmove(p->buf, p->buf + total, p->have);
    }
}

void proto_feed(proto_parser_t *p, const uint8_t *data, size_t len)
{
    while (len) {
        size_t n = sizeof(p->buf) - p->have;
        if (n > len) {
            n = len;
        }
        memcpy(p->buf + p->have, data, n);
        p->have += n;
        data += n;
        len -= n;
        parse(p);
    }
}

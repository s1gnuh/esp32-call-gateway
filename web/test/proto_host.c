// Echoes every valid frame from stdin back to stdout, using the firmware's own parser.
#include <stdio.h>
#include "../../firmware/main/proto.h"
static void echo(uint8_t type, uint8_t seq, const uint8_t *p, size_t n) {
    uint8_t out[PROTO_MAX_PAYLOAD + PROTO_OVERHEAD];
    fwrite(out, 1, proto_encode(out, sizeof out, type, seq, p, n), stdout);
}
int main(void) {
    static proto_parser_t p = {.on_frame = echo};
    uint8_t buf[77];
    size_t n;
    while ((n = fread(buf, 1, sizeof buf, stdin)) > 0) proto_feed(&p, buf, n);
    return 0;
}

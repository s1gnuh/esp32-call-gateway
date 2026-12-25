// Framed serial link to the PC over UART0 (the board's USB port).
#pragma once
#include <stddef.h>
#include <stdint.h>

#include "proto.h"

#define LINK_BAUD 921600

void link_start(proto_frame_cb_t on_frame);

// Never blocks on the UART: if the PC is not keeping up, the frame is dropped and counted.
void link_send(uint8_t type, const uint8_t *payload, size_t len);

uint32_t link_dropped(void);
uint32_t link_crc_errors(void);

// Bluetooth hands-free unit: the iPhone sees the board as a headset.
#pragma once
#include <stddef.h>
#include <stdint.h>

void handsfree_start(void);

// One text command from the PC, for example "answer" or "dial 0901234567".
void handsfree_command(const char *cmd);

// Microphone audio from the PC: PCM s16le at rate_khz.
void handsfree_mic(uint8_t rate_khz, const uint8_t *pcm, size_t len);

// Sends the current state to the PC as JSON.
void handsfree_report(void);

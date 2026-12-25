#include "link.h"

#include <stdarg.h>
#include <stdio.h>

#include "driver/uart.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/ringbuf.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define PORT UART_NUM_0
#define TX_RING_SIZE (12 * 1024)  // about 350 ms of 16 kHz audio

static RingbufHandle_t s_tx_ring;
static SemaphoreHandle_t s_tx_lock;
static uint8_t s_frame[PROTO_MAX_PAYLOAD + PROTO_OVERHEAD];
static uint8_t s_seq[256];
static volatile uint32_t s_dropped;
static proto_parser_t s_parser;

void link_send(uint8_t type, const uint8_t *payload, size_t len)
{
    xSemaphoreTake(s_tx_lock, portMAX_DELAY);
    // The sequence number also advances for dropped frames, so the PC can see the gap.
    size_t n = proto_encode(s_frame, sizeof(s_frame), type, s_seq[type]++, payload, len);
    if (n == 0 || xRingbufferSend(s_tx_ring, s_frame, n, 0) != pdTRUE) {
        s_dropped++;
    }
    xSemaphoreGive(s_tx_lock);
}

uint32_t link_dropped(void)
{
    return s_dropped;
}

uint32_t link_crc_errors(void)
{
    return s_parser.crc_errors;
}

static int log_to_frame(const char *fmt, va_list args)
{
    char line[200];
    int n = vsnprintf(line, sizeof(line), fmt, args);
    if (n > 0) {
        size_t len = (size_t)n < sizeof(line) ? (size_t)n : sizeof(line) - 1;
        link_send(FRAME_LOG, (const uint8_t *)line, len);
    }
    return n;
}

static void tx_task(void *arg)
{
    for (;;) {
        size_t n = 0;
        uint8_t *data = xRingbufferReceiveUpTo(s_tx_ring, &n, portMAX_DELAY, 1024);
        if (data) {
            uart_write_bytes(PORT, data, n);
            vRingbufferReturnItem(s_tx_ring, data);
        }
    }
}

static void rx_task(void *arg)
{
    static uint8_t buf[512];
    for (;;) {
        // Wait for one byte, then take whatever else has arrived.
        int n = uart_read_bytes(PORT, buf, 1, portMAX_DELAY);
        if (n <= 0) {
            continue;
        }
        size_t more = 0;
        uart_get_buffered_data_len(PORT, &more);
        if (more > sizeof(buf) - 1) {
            more = sizeof(buf) - 1;
        }
        if (more) {
            int got = uart_read_bytes(PORT, buf + 1, more, 0);
            if (got > 0) {
                n += got;
            }
        }
        proto_feed(&s_parser, buf, n);
    }
}

void link_start(proto_frame_cb_t on_frame)
{
    const uart_config_t cfg = {
        .baud_rate = LINK_BAUD,
        .data_bits = UART_DATA_8_BITS,
        .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_1,
        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
        .source_clk = UART_SCLK_DEFAULT,
    };
    ESP_ERROR_CHECK(uart_driver_install(PORT, 8192, 4096, 0, NULL, 0));
    ESP_ERROR_CHECK(uart_param_config(PORT, &cfg));
    // Hand received bytes over every 60 bytes or 2 idle symbols to keep latency low.
    ESP_ERROR_CHECK(uart_set_rx_full_threshold(PORT, 60));
    ESP_ERROR_CHECK(uart_set_rx_timeout(PORT, 2));

    s_parser.on_frame = on_frame;
    s_tx_lock = xSemaphoreCreateMutex();
    s_tx_ring = xRingbufferCreate(TX_RING_SIZE, RINGBUF_TYPE_BYTEBUF);
    configASSERT(s_tx_lock && s_tx_ring);

    // Core 1: the Bluetooth stack runs on core 0.
    xTaskCreatePinnedToCore(tx_task, "link_tx", 3072, NULL, 15, NULL, 1);
    xTaskCreatePinnedToCore(rx_task, "link_rx", 5120, NULL, 14, NULL, 1);
    esp_log_set_vprintf(log_to_frame);
}

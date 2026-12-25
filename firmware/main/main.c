#include <string.h>

#include "handsfree.h"
#include "link.h"
#include "nvs_flash.h"

static void on_frame(uint8_t type, uint8_t seq, const uint8_t *payload, size_t len)
{
    if (type == FRAME_AUDIO_TX && len > 1) {
        handsfree_mic(payload[0], payload + 1, len - 1);
    } else if (type == FRAME_COMMAND && len < 64) {
        char cmd[64];
        memcpy(cmd, payload, len);
        cmd[len] = 0;
        handsfree_command(cmd);
    }
}

void app_main(void)
{
    esp_err_t err = nvs_flash_init();  // holds the paired phone's keys
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);
    link_start(on_frame);  // first: the Bluetooth callbacks report through it
    handsfree_start();
}

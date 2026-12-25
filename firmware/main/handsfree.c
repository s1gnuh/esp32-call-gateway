#include "handsfree.h"

#include <ctype.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_app_desc.h"
#include "esp_bt.h"
#include "esp_bt_device.h"
#include "esp_bt_main.h"
#include "esp_gap_bt_api.h"
#include "esp_hf_client_api.h"
#include "esp_hf_client_legacy_api.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "link.h"
#include "nvs.h"

#define TAG "handsfree"
#define DEVICE_NAME "ESP32 Call Gateway"
#define SCAN_LENGTH 10  // in units of 1.28 s
#define LINK_TIMEOUT_US (45LL * 1000000)  // time for the user to answer on the phone
#define PAGE_TIMEOUT_US (20LL * 1000000)  // no answer from the stack by then: try again
#define MAX_PHONES 15                     // CONFIG_BT_SMP_MAX_BONDS
#define PAIRING_WINDOW_US (180LL * 1000000)

// Microphone jitter buffer, in milliseconds.
#define MIC_TARGET_MS 60
#define MIC_MAX_MS 180
#define MIC_BUF_BYTES (16 * 2 * 300)

static struct {
    esp_bd_addr_t peer;
    volatile bool connected;
    volatile uint8_t rate_khz;  // 0 when there is no call audio, otherwise 8 or 16
    int call;                   // 1 while a call is active
    int setup;                  // esp_hf_call_setup_status_t
    int held;
    int battery;
    int signal;
    char number[ESP_BT_HF_CLIENT_NUMBER_LEN + 1];
    int64_t pairing_until;
    bool scanning;
    bool scan_wanted;           // scan as soon as the current connection attempt has ended
    int64_t connecting_until;   // non-zero during a connection attempt
    esp_bd_addr_t target;       // the phone picked in the app
    bool target_wanted;         // connect to it as soon as the radio is free
    int64_t linking_until;      // non-zero while waiting for that phone
    int pair_code;              // the code the phone shows, or -1
    uint32_t mic_underruns;
} s = {.battery = -1, .signal = -1, .pair_code = -1};

static StreamBufferHandle_t s_mic;
static volatile bool s_mic_primed;
static volatile bool s_ready;

/* ---- known phones ---- */

static int bonded_phones(esp_bd_addr_t list[MAX_PHONES])
{
    int n = MAX_PHONES;
    return esp_bt_gap_get_bond_device_list(&n, list) == ESP_OK ? n : 0;
}

static void format_address(char out[13], const esp_bd_addr_t a)
{
    snprintf(out, 13, "%02x%02x%02x%02x%02x%02x", a[0], a[1], a[2], a[3], a[4], a[5]);
}

static void parse_address(esp_bd_addr_t out, const char *hex)
{
    for (int i = 0; i < 6; i++) {
        char byte[3] = {hex[i * 2], hex[i * 2 + 1], 0};
        out[i] = strtoul(byte, NULL, 16);
    }
}

// Sends the name of a paired phone, as kept in flash.
static void report_name(const esp_bd_addr_t addr)
{
    uint8_t out[8 + ESP_BT_GAP_MAX_BDNAME_LEN + 1];
    char key[13];
    nvs_handle_t nvs;
    size_t len = sizeof(out) - 8;
    format_address(key, addr);
    if (nvs_open("names", NVS_READONLY, &nvs) != ESP_OK) {
        return;
    }
    if (nvs_get_str(nvs, key, (char *)out + 8, &len) == ESP_OK && len > 1) {
        memcpy(out, addr, 6);
        out[6] = 0xFF;
        out[7] = 0;
        link_send(FRAME_DEVICE, out, 8 + len - 1);
    }
    nvs_close(nvs);
}

static void save_name(const esp_bd_addr_t addr, const char *name)
{
    char key[13], old[ESP_BT_GAP_MAX_BDNAME_LEN + 1];
    nvs_handle_t nvs;
    size_t len = sizeof(old);
    format_address(key, addr);
    if (nvs_open("names", NVS_READWRITE, &nvs) != ESP_OK) {
        return;
    }
    if (nvs_get_str(nvs, key, old, &len) != ESP_OK || strcmp(old, name)) {
        nvs_set_str(nvs, key, name);
        nvs_commit(nvs);
    }
    nvs_close(nvs);
}

static void erase_name(const esp_bd_addr_t addr)
{
    char key[13];
    nvs_handle_t nvs;
    format_address(key, addr);
    if (nvs_open("names", NVS_READWRITE, &nvs) == ESP_OK) {
        nvs_erase_key(nvs, key);
        nvs_commit(nvs);
        nvs_close(nvs);
    }
}

/* ---- state reports ---- */

static void set_number(const char *number)
{
    size_t n = 0;
    // Keep dialable characters only, so the text is always safe inside JSON.
    for (; number && *number && n < sizeof(s.number) - 1; number++) {
        if (isdigit((unsigned char)*number) || strchr("+*#", *number)) {
            s.number[n++] = *number;
        }
    }
    s.number[n] = 0;
}

void handsfree_report(void)
{
    char json[768], phone[13], bonds[MAX_PHONES * 15 + 1];
    esp_bd_addr_t list[MAX_PHONES];
    int count = bonded_phones(list), used = 0;
    bonds[0] = 0;
    for (int i = 0; i < count; i++) {
        format_address(phone, list[i]);
        used += snprintf(bonds + used, sizeof(bonds) - used, "%s\"%s\"", i ? "," : "", phone);
    }
    format_address(phone, s.linking_until ? s.target : s.peer);
    int n = snprintf(json, sizeof(json),
                     "{\"fw\":\"%s\",\"connected\":%s,\"bonds\":[%s],\"pairing\":%s,\"rate\":%d,"
                     "\"scanning\":%s,\"linking\":%s,\"code\":%d,\"phone\":\"%s\","
                     "\"call\":%d,\"setup\":%d,\"held\":%d,\"number\":\"%s\",\"battery\":%d,"
                     "\"signal\":%d,\"dropped\":%" PRIu32 ",\"crc\":%" PRIu32 ",\"underruns\":%" PRIu32 "}",
                     esp_app_get_description()->version, s.connected ? "true" : "false",
                     bonds,
                     s.pairing_until ? "true" : "false", s.rate_khz * 1000,
                     s.scanning || s.scan_wanted ? "true" : "false", s.linking_until ? "true" : "false",
                     s.pair_code, phone, s.call, s.setup, s.held,
                     s.number, s.battery, s.signal, link_dropped(), link_crc_errors(), s.mic_underruns);
    if (n > 0 && n < (int)sizeof(json)) {
        link_send(FRAME_STATUS, (const uint8_t *)json, n);
    }
}

/* ---- pairing and reconnecting ---- */

static void update_scan_mode(void)
{
    if (s.connected) {
        // Radio time is better spent on the call.
        esp_bt_gap_set_scan_mode(ESP_BT_NON_CONNECTABLE, ESP_BT_NON_DISCOVERABLE);
    } else {
        esp_bt_gap_set_scan_mode(ESP_BT_CONNECTABLE, s.pairing_until ? ESP_BT_GENERAL_DISCOVERABLE
                                                                     : ESP_BT_NON_DISCOVERABLE);
    }
}

static void start_pairing(void)
{
    s.pairing_until = esp_timer_get_time() + PAIRING_WINDOW_US;
    if (s.connected) {
        esp_hf_client_disconnect(s.peer);  // scan mode is updated when this completes
    } else {
        update_scan_mode();
    }
}

static void forget_phone(const esp_bd_addr_t addr)
{
    if (s.connected && !memcmp(addr, s.peer, sizeof(s.peer))) {
        esp_hf_client_disconnect(s.peer);
    }
    esp_bt_gap_remove_bond_device((uint8_t *)addr);
    erase_name(addr);
}

static void forget_all(void)
{
    esp_bd_addr_t list[MAX_PHONES];
    int n = bonded_phones(list);
    for (int i = 0; i < n; i++) {
        forget_phone(list[i]);
    }
    start_pairing();
}

// The phone used last comes first when reconnecting.
static void remember_phone(const esp_bd_addr_t addr)
{
    nvs_handle_t nvs;
    if (nvs_open("gateway", NVS_READWRITE, &nvs) == ESP_OK) {
        esp_bd_addr_t old;
        size_t len = sizeof(old);
        if (nvs_get_blob(nvs, "phone", old, &len) != ESP_OK || memcmp(old, addr, sizeof(old))) {
            nvs_set_blob(nvs, "phone", addr, sizeof(old));
            nvs_commit(nvs);
        }
        nvs_close(nvs);
    }
}

static void connect_to(esp_bd_addr_t addr)
{
    s.connecting_until = esp_timer_get_time() + PAGE_TIMEOUT_US;
    if (esp_hf_client_connect(addr) != ESP_OK) {
        s.connecting_until = 0;
    }
}

static void connect_known_phone(void)
{
    esp_bd_addr_t list[MAX_PHONES], last = {0};
    int n = bonded_phones(list), pick = 0;
    if (n <= 0) {
        return;
    }
    size_t len = sizeof(last);
    nvs_handle_t nvs;
    if (nvs_open("gateway", NVS_READONLY, &nvs) == ESP_OK) {
        nvs_get_blob(nvs, "phone", last, &len);
        nvs_close(nvs);
    }
    for (int i = 0; i < n; i++) {
        if (!memcmp(list[i], last, sizeof(last))) {
            pick = i;
        }
    }
    connect_to(list[pick]);
}

/* ---- finding phones nearby and switching between them ---- */

static bool in_call(void)
{
    return s.call || s.setup || s.rate_khz;
}

// Works next to a connected phone too, as long as no call needs the radio.
static void start_scan(void)
{
    s.scan_wanted = s.connecting_until != 0;
    if (s.scan_wanted) {
        return;  // continues when the attempt has ended
    }
    esp_err_t err = esp_bt_gap_start_discovery(ESP_BT_INQ_MODE_GENERAL_INQUIRY, SCAN_LENGTH, 0);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "scan: %s", esp_err_to_name(err));
    }
}

static void stop_scan(void)
{
    s.scan_wanted = false;
    if (s.scanning) {
        esp_bt_gap_cancel_discovery();
    }
}

// Moves one step closer to the picked phone. Called again whenever a scan, a connection or a
// connection attempt has ended.
static void go_to_target(void)
{
    if (!s.target_wanted) {
        return;
    }
    if (s.scanning) {
        esp_bt_gap_cancel_discovery();
    } else if (s.connected) {
        esp_hf_client_disconnect(s.peer);
    } else if (!s.connecting_until) {
        s.target_wanted = false;
        connect_to(s.target);
    }
}

static void pick_phone(const char *hex)
{
    esp_bd_addr_t addr;
    parse_address(addr, hex);
    if (s.linking_until || in_call() || (s.connected && !memcmp(addr, s.peer, sizeof(addr)))) {
        return;
    }
    memcpy(s.target, addr, sizeof(addr));
    s.scan_wanted = false;
    s.pair_code = -1;
    s.target_wanted = true;
    s.linking_until = esp_timer_get_time() + LINK_TIMEOUT_US;
    go_to_target();
}

static void end_linking(void)
{
    s.linking_until = 0;
    s.target_wanted = false;
    s.pair_code = -1;
}

static void report_device(esp_bt_gap_cb_param_t *param)
{
    uint8_t out[8 + ESP_BT_GAP_MAX_BDNAME_LEN];
    size_t name_len = 0;
    memcpy(out, param->disc_res.bda, 6);
    out[6] = 0xFF;
    out[7] = 0;
    for (int i = 0; i < param->disc_res.num_prop; i++) {
        esp_bt_gap_dev_prop_t *prop = &param->disc_res.prop[i];
        const uint8_t *name = NULL;
        uint8_t len = 0;
        switch (prop->type) {
        case ESP_BT_GAP_DEV_PROP_COD: {
            uint32_t cod;
            memcpy(&cod, prop->val, sizeof(cod));
            out[6] = esp_bt_gap_get_cod_major_dev(cod);
            break;
        }
        case ESP_BT_GAP_DEV_PROP_RSSI:
            out[7] = *(uint8_t *)prop->val;
            break;
        case ESP_BT_GAP_DEV_PROP_BDNAME:
            name = prop->val;
            len = strnlen(prop->val, prop->len);
            break;
        case ESP_BT_GAP_DEV_PROP_EIR:
            name = esp_bt_gap_resolve_eir_data(prop->val, ESP_BT_EIR_TYPE_CMPL_LOCAL_NAME, &len);
            if (!name) {
                name = esp_bt_gap_resolve_eir_data(prop->val, ESP_BT_EIR_TYPE_SHORT_LOCAL_NAME, &len);
            }
            break;
        default:
            break;
        }
        if (name && len) {
            name_len = len < ESP_BT_GAP_MAX_BDNAME_LEN ? len : ESP_BT_GAP_MAX_BDNAME_LEN;
            memcpy(out + 8, name, name_len);
        }
    }
    link_send(FRAME_DEVICE, out, 8 + name_len);
}

static void housekeeping_task(void *arg)
{
    int wait = 3, backoff = 5;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        if (s.pairing_until && esp_timer_get_time() > s.pairing_until) {
            // With no known phone there is nothing else to do, so stay visible.
            s.pairing_until = esp_bt_gap_get_bond_device_num() > 0
                                  ? 0 : esp_timer_get_time() + PAIRING_WINDOW_US;
            update_scan_mode();
        }
        if (s.linking_until && esp_timer_get_time() > s.linking_until) {
            if (!s.connected) {
                esp_hf_client_disconnect(s.target);
            }
            end_linking();
        }
        if (s.connecting_until && esp_timer_get_time() > s.connecting_until && s.pair_code < 0) {
            s.connecting_until = 0;
            go_to_target();
        }
        if (s.connected || s.scanning || s.linking_until || s.connecting_until) {
            wait = 3;
            backoff = 5;
        } else if (!s.pairing_until && --wait <= 0) {
            connect_known_phone();
            wait = backoff;
            backoff = backoff < 30 ? backoff * 2 : 40;
        }
        handsfree_report();
    }
}

static void gap_cb(esp_bt_gap_cb_event_t event, esp_bt_gap_cb_param_t *param)
{
    switch (event) {
    case ESP_BT_GAP_AUTH_CMPL_EVT:
        if (param->auth_cmpl.stat == ESP_BT_STATUS_SUCCESS) {
            ESP_LOGI(TAG, "paired");
        } else {
            ESP_LOGW(TAG, "pairing failed, status %d", param->auth_cmpl.stat);
            end_linking();
        }
        s.pair_code = -1;
        break;
    case ESP_BT_GAP_DISC_RES_EVT:
        report_device(param);
        return;
    case ESP_BT_GAP_DISC_STATE_CHANGED_EVT:
        s.scanning = param->disc_st_chg.state == ESP_BT_GAP_DISCOVERY_STARTED;
        if (!s.scanning) {
            go_to_target();
        }
        break;
    case ESP_BT_GAP_READ_REMOTE_NAME_EVT:
        if (param->read_rmt_name.stat == ESP_BT_STATUS_SUCCESS && param->read_rmt_name.rmt_name[0]) {
            save_name(param->read_rmt_name.bda, (const char *)param->read_rmt_name.rmt_name);
            report_name(param->read_rmt_name.bda);
        }
        return;
    case ESP_BT_GAP_CFM_REQ_EVT:
        // The PC shows this code, and the user confirms it on the phone. The board itself
        // agrees only while pairing is open or for the phone that was picked.
        s.pair_code = param->cfm_req.num_val;
        esp_bt_gap_ssp_confirm_reply(param->cfm_req.bda, s.pairing_until || s.linking_until);
        break;
    case ESP_BT_GAP_PIN_REQ_EVT: {
        esp_bt_pin_code_t pin = {'0', '0', '0', '0'};
        esp_bt_gap_pin_reply(param->pin_req.bda, s.pairing_until != 0, 4, pin);
        break;
    }
    default:
        return;
    }
    handsfree_report();
}

/* ---- call audio ---- */

static void on_call_audio(const uint8_t *buf, uint32_t len)
{
    static uint8_t payload[PROTO_MAX_PAYLOAD];
    uint8_t rate = s.rate_khz;
    if (!rate) {
        return;
    }
    while (len) {
        uint32_t n = len < sizeof(payload) - 2 ? len : sizeof(payload) - 2;
        payload[0] = rate;
        memcpy(payload + 1, buf, n);
        link_send(FRAME_AUDIO_RX, payload, n + 1);
        buf += n;
        len -= n;
    }
    // Send one microphone block for each block received: the phone sets the pace.
    esp_hf_client_outgoing_data_ready();
}

static uint32_t on_mic_needed(uint8_t *buf, uint32_t len)
{
    const size_t per_ms = s.rate_khz * 2;
    size_t have = xStreamBufferBytesAvailable(s_mic);

    if (have > MIC_MAX_MS * per_ms) {
        // The PC clock runs ahead or the PC stalled: skip old audio to bound the delay.
        uint8_t skip[64];
        while (have > MIC_TARGET_MS * per_ms) {
            size_t got = xStreamBufferReceive(s_mic, skip, sizeof(skip), 0);
            if (!got) {
                break;
            }
            have -= got;
        }
    }
    if (!s_mic_primed && have >= MIC_TARGET_MS * per_ms) {
        s_mic_primed = true;
    }
    if (s_mic_primed && have >= len) {
        size_t got = xStreamBufferReceive(s_mic, buf, len, 0);
        memset(buf + got, 0, len - got);
    } else {
        if (s_mic_primed) {
            s_mic_primed = false;
            s.mic_underruns++;
        }
        memset(buf, 0, len);  // keep the link running with silence
    }
    return len;
}

void handsfree_mic(uint8_t rate_khz, const uint8_t *pcm, size_t len)
{
    len &= ~(size_t)1;
    // All or nothing, so that samples never get split.
    if (rate_khz && rate_khz == s.rate_khz && xStreamBufferSpacesAvailable(s_mic) >= len) {
        xStreamBufferSend(s_mic, pcm, len, 0);
    }
}

static void set_audio(uint8_t rate_khz)
{
    s.rate_khz = 0;
    s_mic_primed = false;
    xStreamBufferReset(s_mic);  // no microphone audio left over from the previous call
    s.rate_khz = rate_khz;
    if (rate_khz) {
        stop_scan();
        esp_hf_client_register_data_callback(on_call_audio, on_mic_needed);
    }
    ESP_LOGI(TAG, "call audio: %d kHz", rate_khz);
}

/* ---- hands-free events ---- */

static void refresh_call(void)
{
    if (s.call || s.setup) {
        stop_scan();
        esp_hf_client_query_current_calls();  // gives the number for outgoing calls too
    } else {
        s.number[0] = 0;
    }
}

static void hf_cb(esp_hf_client_cb_event_t event, esp_hf_client_cb_param_t *param)
{
    switch (event) {
    case ESP_HF_CLIENT_CONNECTION_STATE_EVT:
        switch (param->conn_stat.state) {
        case ESP_HF_CLIENT_CONNECTION_STATE_SLC_CONNECTED:
            memcpy(s.peer, param->conn_stat.remote_bda, sizeof(s.peer));
            s.connected = true;
            s.connecting_until = 0;
            s.scan_wanted = false;
            if (s.linking_until && memcmp(s.peer, s.target, sizeof(s.peer))) {
                // Another phone was faster than the picked one.
                s.target_wanted = true;
                go_to_target();
                break;
            }
            s.pairing_until = 0;
            end_linking();
            remember_phone(s.peer);
            esp_bt_gap_read_remote_name(s.peer);
            esp_hf_client_volume_update(ESP_HF_VOLUME_CONTROL_TARGET_SPK, 15);
            esp_hf_client_volume_update(ESP_HF_VOLUME_CONTROL_TARGET_MIC, 15);
            update_scan_mode();
            break;
        case ESP_HF_CLIENT_CONNECTION_STATE_DISCONNECTED:
            s.connected = false;
            s.call = s.setup = s.held = 0;
            s.battery = s.signal = -1;
            s.number[0] = 0;
            s.rate_khz = 0;
            s.connecting_until = 0;
            if (s.target_wanted) {
                go_to_target();
            } else {
                end_linking();
            }
            update_scan_mode();
            if (s.scan_wanted) {
                start_scan();
            }
            break;
        default:
            break;
        }
        ESP_LOGI(TAG, "connection state %d", param->conn_stat.state);
        break;
    case ESP_HF_CLIENT_AUDIO_STATE_EVT:
        if (param->audio_stat.state == ESP_HF_CLIENT_AUDIO_STATE_CONNECTED_MSBC) {
            set_audio(16);
        } else if (param->audio_stat.state == ESP_HF_CLIENT_AUDIO_STATE_CONNECTED) {
            set_audio(8);
        } else if (param->audio_stat.state == ESP_HF_CLIENT_AUDIO_STATE_DISCONNECTED) {
            set_audio(0);
        }
        break;
    case ESP_HF_CLIENT_CIND_CALL_EVT:
        s.call = param->call.status;
        refresh_call();
        break;
    case ESP_HF_CLIENT_CIND_CALL_SETUP_EVT:
        s.setup = param->call_setup.status;
        refresh_call();
        break;
    case ESP_HF_CLIENT_CIND_CALL_HELD_EVT:
        s.held = param->call_held.status;
        break;
    case ESP_HF_CLIENT_CIND_BATTERY_LEVEL_EVT:
        s.battery = param->battery_level.value;
        break;
    case ESP_HF_CLIENT_CIND_SIGNAL_STRENGTH_EVT:
        s.signal = param->signal_strength.value;
        break;
    case ESP_HF_CLIENT_CLIP_EVT:
        set_number(param->clip.number);
        break;
    case ESP_HF_CLIENT_CLCC_EVT:
        if (param->clcc.number && param->clcc.number[0]) {
            set_number(param->clcc.number);
        }
        break;
    default:
        return;
    }
    handsfree_report();
}

/* ---- commands ---- */

void handsfree_command(const char *cmd)
{
    if (!s_ready) {
        return;
    }
    esp_err_t err = ESP_OK;
    if (!strcmp(cmd, "status")) {
        // Falls through to the report below.
    } else if (!strcmp(cmd, "pair")) {
        start_pairing();
    } else if (!strcmp(cmd, "forget")) {
        forget_all();
    } else if (!strcmp(cmd, "scan")) {
        if (!s.scanning && !s.linking_until && !in_call()) {
            start_scan();
        }
    } else if (!strncmp(cmd, "connect ", 8) && strlen(cmd) == 20 &&
               strspn(cmd + 8, "0123456789abcdef") == 12) {
        pick_phone(cmd + 8);
    } else if (!strcmp(cmd, "phones")) {
        esp_bd_addr_t list[MAX_PHONES];
        int n = bonded_phones(list);
        for (int i = 0; i < n; i++) {
            report_name(list[i]);
        }
    } else if (!strncmp(cmd, "forget ", 7) && strlen(cmd) == 19 &&
               strspn(cmd + 7, "0123456789abcdef") == 12) {
        esp_bd_addr_t addr;
        parse_address(addr, cmd + 7);
        forget_phone(addr);
    } else if (!s.connected) {
        ESP_LOGW(TAG, "no phone connected, ignored: %s", cmd);
    } else if (!strcmp(cmd, "answer")) {
        err = esp_hf_client_answer_call();
    } else if (!strcmp(cmd, "hangup")) {
        err = esp_hf_client_reject_call();  // AT+CHUP: rejects or ends the call
    } else if (!strcmp(cmd, "audio on")) {
        err = esp_hf_client_connect_audio(s.peer);
    } else if (!strcmp(cmd, "audio off")) {
        err = esp_hf_client_disconnect_audio(s.peer);
    } else if (!strncmp(cmd, "dial ", 5) && cmd[5] && strspn(cmd + 5, "0123456789+*#") == strlen(cmd + 5) &&
               strlen(cmd + 5) <= ESP_BT_HF_CLIENT_NUMBER_LEN) {
        err = esp_hf_client_dial(cmd + 5);
    } else if (!strncmp(cmd, "dtmf ", 5) && cmd[5] && !cmd[6] && strchr("0123456789*#", cmd[5])) {
        err = esp_hf_client_send_dtmf(cmd[5]);
    } else {
        ESP_LOGW(TAG, "unknown command");
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "%s: %s", cmd, esp_err_to_name(err));
    }
    handsfree_report();
}

/* ---- start-up ---- */

void handsfree_start(void)
{
    s_mic = xStreamBufferCreate(MIC_BUF_BYTES, 1);
    configASSERT(s_mic);

    ESP_ERROR_CHECK(esp_bt_controller_mem_release(ESP_BT_MODE_BLE));
    esp_bt_controller_config_t bt_cfg = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_bt_controller_init(&bt_cfg));
    ESP_ERROR_CHECK(esp_bt_controller_enable(ESP_BT_MODE_CLASSIC_BT));
    esp_bluedroid_config_t bd_cfg = BT_BLUEDROID_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_bluedroid_init_with_cfg(&bd_cfg));
    ESP_ERROR_CHECK(esp_bluedroid_enable());

    ESP_ERROR_CHECK(esp_bt_gap_register_callback(gap_cb));
    ESP_ERROR_CHECK(esp_bt_gap_set_device_name(DEVICE_NAME));
    ESP_ERROR_CHECK(esp_hf_client_register_callback(hf_cb));
    ESP_ERROR_CHECK(esp_hf_client_init());

    // The phone asks its user to compare a code, which the PC shows (see gap_cb).
    esp_bt_io_cap_t iocap = ESP_BT_IO_CAP_IO;
    esp_bt_gap_set_security_param(ESP_BT_SP_IOCAP_MODE, &iocap, sizeof(uint8_t));

    if (esp_bt_gap_get_bond_device_num() == 0) {
        start_pairing();
    } else {
        update_scan_mode();
    }
    s_ready = true;
    xTaskCreatePinnedToCore(housekeeping_task, "housekeeping", 5120, NULL, 3, NULL, 1);
}

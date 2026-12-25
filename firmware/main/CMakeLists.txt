idf_component_register(SRCS "main.c" "proto.c" "link.c" "handsfree.c"
                       PRIV_REQUIRES bt nvs_flash esp_driver_uart esp_ringbuf esp_app_format
                       INCLUDE_DIRS ".")

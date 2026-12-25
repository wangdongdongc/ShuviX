#ifndef ShuviXHostExecdBridging_h
#define ShuviXHostExecdBridging_h

#include <stdint.h>

void *shuvix_execd_host_start(const char *psk_hex, int32_t *out_host_write_fd, int32_t *out_host_read_fd);
void shuvix_execd_host_stop(void *handle);

#endif /* ShuviXHostExecdBridging_h */

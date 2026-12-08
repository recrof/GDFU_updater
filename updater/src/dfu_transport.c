#include <zephyr/sys/util.h>

#include "dfu_transport.h"

/* Every transport this build carries. GDFU needs an enabled semtech,sx1262
 * node (see CONFIG_APP_GDFU in updater/Kconfig). */
static const struct dfu_transport *const s_transports[] = {
#ifdef CONFIG_APP_GDFU
	&dfu_transport_gdfu,
#endif
};

const struct dfu_transport *const *dfu_transport_list(size_t *count)
{
	*count = ARRAY_SIZE(s_transports);
	return s_transports;
}

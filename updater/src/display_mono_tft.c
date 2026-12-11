/*
 * A colour TFT shown as a 1-bit display (devicetree "gdfu,mono-tft").
 *
 * Ported from ZephCore's helpers/ui/display_mono_tft.c
 * (Copyright (c) 2026 ZephCore, MIT). Changes: the size comes from the panel
 * node, blanking switches an optional backlight, and the init priority is
 * after the panel's rather than equal to it.
 *
 * SPDX-License-Identifier: MIT
 *
 * Why it exists: ui.c draws with the character framebuffer, which sizes its
 * buffer from the display's pixel format. A 160x80 RGB565 panel would cost
 * 25.6 KB of heap; as MONO01 it is 1600 bytes, and ui.c, written for 128x64
 * OLEDs, runs on it unchanged. A lit pixel is white, an unlit one black.
 */

#define DT_DRV_COMPAT gdfu_mono_tft

#include <zephyr/device.h>
#include <zephyr/drivers/display.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/byteorder.h>
#include <string.h>

LOG_MODULE_REGISTER(display_mono_tft, CONFIG_DISPLAY_LOG_LEVEL);

/* One instance: the board's one display. */
#define TFT_NODE DT_INST_PHANDLE(0, tft_dev)
#define TFT_W    DT_PROP(TFT_NODE, width)
#define TFT_H    DT_PROP(TFT_NODE, height)

struct mono_tft_config {
	const struct device *tft;
	struct gpio_dt_spec backlight;   /* .port NULL when there is none */
};

struct mono_tft_data {
	/* One row of RGB565. Static, not on the caller's stack (the UI thread
	 * also reaches LittleFS). */
	uint16_t line[TFT_W];
};

static void backlight(const struct device *dev, bool on)
{
	const struct mono_tft_config *cfg = dev->config;

	if (cfg->backlight.port != NULL) {
		(void)gpio_pin_set_dt(&cfg->backlight, on ? 1 : 0);
	}
}

static int mono_tft_blanking_on(const struct device *dev)
{
	const struct mono_tft_config *cfg = dev->config;

	backlight(dev, false);
	return display_blanking_on(cfg->tft);
}

static int mono_tft_blanking_off(const struct device *dev)
{
	const struct mono_tft_config *cfg = dev->config;
	int rc = display_blanking_off(cfg->tft);

	backlight(dev, true);
	return rc;
}

static int mono_tft_write(const struct device *dev, const uint16_t x,
			  const uint16_t y,
			  const struct display_buffer_descriptor *desc,
			  const void *buf)
{
	const struct mono_tft_config *cfg = dev->config;
	struct mono_tft_data *data = dev->data;
	const uint8_t *src = buf;
	/* The pitch is in pixels; a MONO01 row is that many bits. */
	const size_t pitch_bytes = (desc->pitch + 7U) / 8U;
	const struct display_buffer_descriptor row = {
		.buf_size = (uint32_t)desc->width * 2U,
		.width = desc->width,
		.height = 1U,
		.pitch = desc->width,
	};

	if (desc->width > TFT_W) {
		return -EINVAL;
	}
	for (uint16_t r = 0; r < desc->height; r++) {
		const uint8_t *bits = src + (size_t)r * pitch_bytes;

		for (uint16_t c = 0; c < desc->width; c++) {
			/* MONO01, row-major, LSB first: pixel c is bit c%8 of
			 * byte c/8, and 1 is lit. */
			bool on = (bits[c / 8U] >> (c & 7U)) & 1U;

			/* Big-endian on the wire; symmetric for 0x0000/0xFFFF,
			 * kept so a colour other than white stays right. */
			data->line[c] = sys_cpu_to_be16(on ? 0xFFFFU : 0x0000U);
		}
		int rc = display_write(cfg->tft, x, y + r, &row, data->line);

		if (rc != 0) {
			return rc;
		}
	}
	return 0;
}

static void mono_tft_get_capabilities(const struct device *dev,
				      struct display_capabilities *caps)
{
	ARG_UNUSED(dev);
	memset(caps, 0, sizeof(*caps));
	caps->x_resolution = TFT_W;
	caps->y_resolution = TFT_H;
	caps->supported_pixel_formats = PIXEL_FORMAT_MONO01;
	caps->current_pixel_format = PIXEL_FORMAT_MONO01;
	/* screen_info 0: row-major ("horizontally tiled"), LSB first. */
}

static int mono_tft_set_pixel_format(const struct device *dev,
				     const enum display_pixel_format pf)
{
	ARG_UNUSED(dev);
	return pf == PIXEL_FORMAT_MONO01 ? 0 : -ENOTSUP;
}

static int mono_tft_init(const struct device *dev)
{
	const struct mono_tft_config *cfg = dev->config;

	if (!device_is_ready(cfg->tft)) {
		LOG_ERR("panel %s not ready", cfg->tft->name);
		return -ENODEV;
	}
	if (cfg->backlight.port != NULL) {
		if (!gpio_is_ready_dt(&cfg->backlight)) {
			return -ENODEV;
		}
		/* Dark until the first unblank: the panel's RAM holds noise
		 * until ui.c has drawn over it. */
		int rc = gpio_pin_configure_dt(&cfg->backlight, GPIO_OUTPUT_INACTIVE);

		if (rc != 0) {
			return rc;
		}
	}
	return 0;
}

static DEVICE_API(display, mono_tft_api) = {
	.blanking_on = mono_tft_blanking_on,
	.blanking_off = mono_tft_blanking_off,
	.write = mono_tft_write,
	.get_capabilities = mono_tft_get_capabilities,
	.set_pixel_format = mono_tft_set_pixel_format,
};

static struct mono_tft_data mono_tft_data;
static const struct mono_tft_config mono_tft_config = {
	.tft = DEVICE_DT_GET(TFT_NODE),
	.backlight = GPIO_DT_SPEC_INST_GET_OR(0, backlight_gpios, {0}),
};

DEVICE_DT_INST_DEFINE(0, mono_tft_init, NULL, &mono_tft_data, &mono_tft_config,
		      POST_KERNEL, CONFIG_APP_DISPLAY_MONO_TFT_INIT_PRIORITY,
		      &mono_tft_api);

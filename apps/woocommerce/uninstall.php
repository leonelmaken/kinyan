<?php
/**
 * Uninstall: remove the plugin settings (space link, store code) and scheduled re-checks.
 *
 * @package kinyan-mobile-money
 */

defined( 'WP_UNINSTALL_PLUGIN' ) || exit;
delete_option( 'woocommerce_kinyan_settings' );
wp_clear_scheduled_hook( 'kinyan_mm_recheck' );

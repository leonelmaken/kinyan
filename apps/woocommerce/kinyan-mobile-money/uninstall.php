<?php
/**
 * Uninstall: remove the plugin settings (space link, store code) and scheduled re-checks.
 *
 * @package kinyan-mobile-money
 */

defined( 'WP_UNINSTALL_PLUGIN' ) || exit;
delete_option( 'woocommerce_kinyan_settings' );
wp_clear_scheduled_hook( 'kinyan_mm_recheck' );
if ( function_exists( 'as_unschedule_all_actions' ) ) {
	as_unschedule_all_actions( 'kinyan_mm_recheck', array(), 'kinyan-mobile-money' );
}
delete_option( 'kinyan_mm_silent' );
delete_transient( 'kinyan_mm_silent_mail' );
delete_option( 'kinyan_mm_waits' );
delete_option( 'kinyan_mm_incident' );
delete_transient( 'kinyan_mm_incident_mail' );
delete_transient( 'kinyan_mm_stuck_mail' );

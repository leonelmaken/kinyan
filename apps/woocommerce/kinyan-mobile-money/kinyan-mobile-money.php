<?php
/**
 * Plugin Name:       Kinyan Mobile Money
 * Plugin URI:        https://github.com/leonelmaken/kinyan
 * Description:       Verified MTN MoMo and Orange Money payments for WooCommerce. The customer pays from their phone and pastes the transaction ID from their SMS; the order is confirmed only once Kinyan sees the money on the merchant's account. Never on a screenshot.
 * Version:           0.5.0
 * Requires at least: 6.5
 * Requires PHP:      7.4
 * Requires Plugins:  woocommerce
 * Author:            Leonel Maken
 * Author URI:        https://leonelmaken.com
 * License:           GPLv2 or later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       kinyan-mobile-money
 * Domain Path:       /languages
 * WC requires at least: 8.0
 * WC tested up to:   11.3
 */

defined( 'ABSPATH' ) || exit;

define( 'KINYAN_MM_VERSION', '0.5.0' );
define( 'KINYAN_MM_FILE', __FILE__ );

// Compatible with High-Performance Order Storage and the block-based checkout.
add_action( 'before_woocommerce_init', function () {
	if ( class_exists( \Automattic\WooCommerce\Utilities\FeaturesUtil::class ) ) {
		\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', __FILE__, true );
		\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'cart_checkout_blocks', __FILE__, true );
	}
} );

add_action( 'init', function () {
	load_plugin_textdomain( 'kinyan-mobile-money', false, dirname( plugin_basename( __FILE__ ) ) . '/languages' );
} );

add_action( 'plugins_loaded', function () {
	if ( ! class_exists( 'WC_Payment_Gateway' ) ) {
		return;
	}
	require_once __DIR__ . '/includes/class-kinyan-client.php';
	require_once __DIR__ . '/includes/class-wc-gateway-kinyan.php';

	add_filter( 'woocommerce_payment_gateways', function ( $gateways ) {
		$gateways[] = 'WC_Gateway_Kinyan';
		return $gateways;
	} );

	// Background re-checks of orders waiting for their payment.
	add_action( 'kinyan_mm_recheck', array( 'WC_Gateway_Kinyan', 'recheck' ), 10, 2 );

	// Warning in the dashboard when the merchant's phone stops forwarding SMS.
	add_action( 'admin_notices', array( 'WC_Gateway_Kinyan', 'admin_notice' ) );

	// "Re-check payment with Kinyan" in the order actions (admin).
	add_filter( 'woocommerce_order_actions', function ( $actions, $order = null ) {
		if ( $order instanceof WC_Order && 'kinyan' === $order->get_payment_method() ) {
			$actions['kinyan_mm_recheck'] = __( 'Re-check payment with Kinyan', 'kinyan-mobile-money' );
		}
		return $actions;
	}, 10, 2 );
	add_action( 'woocommerce_order_action_kinyan_mm_recheck', function ( $order ) {
		WC_Gateway_Kinyan::recheck( $order->get_id(), 0, true );
	} );
} );

// Block-based checkout (default since WooCommerce 8.3).
add_action( 'woocommerce_blocks_loaded', function () {
	if ( ! class_exists( \Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType::class ) ) {
		return;
	}
	require_once __DIR__ . '/includes/class-kinyan-blocks.php';
	add_action( 'woocommerce_blocks_payment_method_type_registration', function ( $registry ) {
		$registry->register( new Kinyan_Blocks() );
	} );
} );

// Suggested text for the site's privacy policy.
add_action( 'admin_init', function () {
	if ( ! function_exists( 'wp_add_privacy_policy_content' ) ) {
		return;
	}
	$content = '<p>' . esc_html__( 'When you pay by Mobile Money, the transaction ID you enter, the last 4 digits of the number you paid from, the order amount and the order number are sent to Kinyan (verifie.leonelmaken.com) to check that the payment reached our account and came from you. Your name, email address and full phone number are not sent.', 'kinyan-mobile-money' ) . '</p>';
	wp_add_privacy_policy_content( 'Kinyan Mobile Money', wp_kses_post( $content ) );
} );

// "Settings" link in the plugins list.
add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), function ( $links ) {
	$url = admin_url( 'admin.php?page=wc-settings&tab=checkout&section=kinyan' );
	array_unshift( $links, '<a href="' . esc_url( $url ) . '">' . esc_html__( 'Settings', 'kinyan-mobile-money' ) . '</a>' );
	return $links;
} );

register_deactivation_hook( __FILE__, function () {
	wp_clear_scheduled_hook( 'kinyan_mm_recheck' );
} );

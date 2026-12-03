<?php
/**
 * Plugin Name:       Kinyan – Mobile Money vérifié
 * Plugin URI:        https://github.com/leonelmaken/kinyan
 * Description:       Paiement MTN MoMo / Orange Money : le client paie, colle l'ID de son SMS, et la commande se valide seule quand Kinyan confirme que l'argent est arrivé. Jamais sur une simple capture d'écran.
 * Version:           0.1.0
 * Requires at least: 6.4
 * Requires PHP:      7.4
 * Author:            Leonel Maken
 * Author URI:        https://leonelmaken.com
 * License:           MIT
 * Text Domain:       kinyan-paiement
 * WC requires at least: 8.0
 * WC tested up to:   11.3
 */

defined( 'ABSPATH' ) || exit;

define( 'KINYAN_PAIEMENT_VERSION', '0.1.0' );
define( 'KINYAN_PAIEMENT_FILE', __FILE__ );

// Compatible avec le stockage moderne des commandes (HPOS) et la caisse en blocs.
add_action( 'before_woocommerce_init', function () {
	if ( class_exists( \Automattic\WooCommerce\Utilities\FeaturesUtil::class ) ) {
		\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', __FILE__, true );
		\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'cart_checkout_blocks', __FILE__, true );
	}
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

	// Revérification automatique des commandes « en attente » (toutes les 5 minutes, pendant 1 heure).
	add_action( 'kinyan_reverifier', array( 'WC_Gateway_Kinyan', 'reverifier' ), 10, 2 );

	// Bouton « Revérifier avec Kinyan » dans la page d'une commande (admin).
	add_filter( 'woocommerce_order_actions', function ( $actions, $order = null ) {
		if ( $order instanceof WC_Order && 'kinyan' === $order->get_payment_method() ) {
			$actions['kinyan_reverifier'] = __( 'Revérifier le paiement avec Kinyan', 'kinyan-paiement' );
		}
		return $actions;
	}, 10, 2 );
	add_action( 'woocommerce_order_action_kinyan_reverifier', function ( $order ) {
		WC_Gateway_Kinyan::reverifier( $order->get_id(), 0, true );
	} );
} );

// Caisse en blocs (WooCommerce 8.3+ par défaut).
add_action( 'woocommerce_blocks_loaded', function () {
	if ( ! class_exists( \Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType::class ) ) {
		return;
	}
	require_once __DIR__ . '/includes/class-kinyan-blocks.php';
	add_action( 'woocommerce_blocks_payment_method_type_registration', function ( $registry ) {
		$registry->register( new Kinyan_Blocks() );
	} );
} );

// Lien « Réglages » dans la liste des extensions.
add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), function ( $links ) {
	$url = admin_url( 'admin.php?page=wc-settings&tab=checkout&section=kinyan' );
	array_unshift( $links, '<a href="' . esc_url( $url ) . '">' . esc_html__( 'Réglages', 'kinyan-paiement' ) . '</a>' );
	return $links;
} );

register_deactivation_hook( __FILE__, function () {
	wp_clear_scheduled_hook( 'kinyan_reverifier' );
} );

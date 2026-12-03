<?php
/**
 * The same gateway in the block-based checkout (WooCommerce 8.3+).
 * The script shows the instructions and the transaction ID field; the server does everything else.
 */

defined( 'ABSPATH' ) || exit;

use Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType;

final class Kinyan_Blocks extends AbstractPaymentMethodType {

	protected $name = 'kinyan';

	public function initialize() {
		$this->settings = get_option( 'woocommerce_kinyan_settings', array() );
	}

	private function gateway() {
		$gateways = WC()->payment_gateways() ? WC()->payment_gateways()->payment_gateways() : array();
		return isset( $gateways['kinyan'] ) ? $gateways['kinyan'] : null;
	}

	public function is_active() {
		$g = $this->gateway();
		return $g && $g->is_available();
	}

	public function get_payment_method_script_handles() {
		wp_register_script(
			'kinyan-mobile-money-blocks',
			plugins_url( 'assets/blocks.js', KINYAN_MM_FILE ),
			array( 'wc-blocks-registry', 'wc-settings', 'wp-element', 'wp-html-entities', 'wp-i18n' ),
			KINYAN_MM_VERSION,
			true
		);
		wp_set_script_translations( 'kinyan-mobile-money-blocks', 'kinyan-mobile-money', plugin_dir_path( KINYAN_MM_FILE ) . 'languages' );
		return array( 'kinyan-mobile-money-blocks' );
	}

	public function get_payment_method_data() {
		$g     = $this->gateway();
		$total = WC()->cart ? WC()->cart->get_total( 'edit' ) : 0;
		$c     = $g ? $g->instructions( $total ) : array( 'amount' => '0', 'operators' => array(), 'holder' => '' );
		return array(
			'title'       => $g ? $g->title : 'Mobile Money',
			'description' => $g ? $g->description : '',
			'operators'   => $c['operators'],
			'holder'      => $c['holder'],
			'supports'    => array( 'products' ),
		);
	}
}

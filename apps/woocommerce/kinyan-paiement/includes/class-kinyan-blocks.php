<?php
/**
 * La même passerelle dans la caisse en blocs (WooCommerce 8.3+).
 * Le script affiche les consignes et le champ « ID de transaction » ; le serveur fait tout le reste.
 */

defined( 'ABSPATH' ) || exit;

use Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType;

final class Kinyan_Blocks extends AbstractPaymentMethodType {

	protected $name = 'kinyan';

	public function initialize() {
		$this->settings = get_option( 'woocommerce_kinyan_settings', array() );
	}

	private function passerelle() {
		$gateways = WC()->payment_gateways() ? WC()->payment_gateways()->payment_gateways() : array();
		return isset( $gateways['kinyan'] ) ? $gateways['kinyan'] : null;
	}

	public function is_active() {
		$g = $this->passerelle();
		return $g && $g->is_available();
	}

	public function get_payment_method_script_handles() {
		wp_register_script(
			'kinyan-blocks',
			plugins_url( 'assets/blocks.js', KINYAN_PAIEMENT_FILE ),
			array( 'wc-blocks-registry', 'wc-settings', 'wp-element', 'wp-html-entities' ),
			KINYAN_PAIEMENT_VERSION,
			true
		);
		return array( 'kinyan-blocks' );
	}

	public function get_payment_method_data() {
		$g     = $this->passerelle();
		$total = WC()->cart ? WC()->cart->get_total( 'edit' ) : 0;
		$c     = $g ? $g->consignes( $total ) : array( 'montant' => '0', 'lignes' => array(), 'nom' => '' );
		return array(
			'title'       => $g ? $g->title : 'Mobile Money',
			'description' => $g ? $g->description : '',
			'lignes'      => $c['lignes'],
			'nom'         => $c['nom'],
			'supports'    => array( 'products' ),
		);
	}
}

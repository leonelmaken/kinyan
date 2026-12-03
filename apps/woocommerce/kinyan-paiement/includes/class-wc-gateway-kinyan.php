<?php
/**
 * Passerelle « Mobile Money vérifié par Kinyan ».
 *
 * Le client envoie le montant par MTN MoMo ou Orange Money, puis colle l'ID de son SMS de confirmation.
 *   LIVRER        → commande payée (« En cours »), automatiquement.
 *   ATTENDRE      → commande « En attente » ; revérifiée toutes les 5 minutes pendant 1 heure.
 *   NE_PAS_LIVRER → la commande n'est pas validée, le client voit pourquoi (mauvais montant, ID déjà utilisé…).
 */

defined( 'ABSPATH' ) || exit;

class WC_Gateway_Kinyan extends WC_Payment_Gateway {

	const DEVISES        = array( 'XAF', 'XOF' );
	const ESSAIS_MAX     = 12;
	const PAUSE_SECONDES = 300;

	public function __construct() {
		$this->id                 = 'kinyan';
		$this->method_title       = __( 'Mobile Money vérifié (Kinyan)', 'kinyan-paiement' );
		$this->method_description = __( 'Le client paie par MTN MoMo ou Orange Money et colle l\'ID de son SMS. Kinyan vérifie sur le compte du commerçant que l\'argent est vraiment arrivé avant de valider la commande.', 'kinyan-paiement' );
		$this->has_fields         = true;
		$this->supports           = array( 'products' );

		$this->init_form_fields();
		$this->init_settings();

		$this->title       = $this->get_option( 'title' );
		$this->description = $this->get_option( 'description' );
		$this->enabled     = $this->get_option( 'enabled' );

		add_action( 'woocommerce_update_options_payment_gateways_' . $this->id, array( $this, 'process_admin_options' ) );
		add_action( 'woocommerce_thankyou_' . $this->id, array( $this, 'message_merci' ) );
	}

	public function init_form_fields() {
		$this->form_fields = array(
			'enabled'     => array(
				'title'   => __( 'Activer', 'kinyan-paiement' ),
				'type'    => 'checkbox',
				'label'   => __( 'Proposer le paiement Mobile Money vérifié', 'kinyan-paiement' ),
				'default' => 'no',
			),
			'title'       => array(
				'title'   => __( 'Nom affiché au client', 'kinyan-paiement' ),
				'type'    => 'text',
				'default' => __( 'Mobile Money (MTN MoMo, Orange Money)', 'kinyan-paiement' ),
			),
			'description' => array(
				'title'   => __( 'Texte sous le nom', 'kinyan-paiement' ),
				'type'    => 'textarea',
				'default' => __( 'Paie avec ton téléphone, puis colle l\'ID de transaction reçu par SMS. Ta commande est confirmée dès que le paiement est arrivé.', 'kinyan-paiement' ),
			),
			'numero_mtn'  => array(
				'title'       => __( 'Numéro MTN MoMo qui reçoit', 'kinyan-paiement' ),
				'type'        => 'text',
				'description' => __( 'Laisser vide si tu n\'encaisses pas par MTN.', 'kinyan-paiement' ),
				'placeholder' => '6XX XX XX XX',
			),
			'numero_om'   => array(
				'title'       => __( 'Numéro Orange Money qui reçoit', 'kinyan-paiement' ),
				'type'        => 'text',
				'description' => __( 'Laisser vide si tu n\'encaisses pas par Orange.', 'kinyan-paiement' ),
				'placeholder' => '69X XX XX XX',
			),
			'nom_compte'  => array(
				'title'       => __( 'Nom du titulaire', 'kinyan-paiement' ),
				'type'        => 'text',
				'description' => __( 'Le nom que le client verra en payant : il le compare avant de valider.', 'kinyan-paiement' ),
			),
			'lien'        => array(
				'title'       => __( 'Lien de ton espace Kinyan', 'kinyan-paiement' ),
				'type'        => 'text',
				'description' => __( 'Ex. https://verifie.leonelmaken.com/b/abcdefgh23 — crée ton espace gratuitement sur verifie.leonelmaken.com.', 'kinyan-paiement' ),
			),
			'code'        => array(
				'title'       => __( 'Code boutique', 'kinyan-paiement' ),
				'type'        => 'password',
				'description' => __( 'Le code caisse de ton espace (pas le code gérant). Il reste sur ton serveur, jamais dans la page du client.', 'kinyan-paiement' ),
			),
		);
	}

	public function process_admin_options() {
		$ok   = parent::process_admin_options();
		$lien = $this->get_option( 'lien' );
		if ( '' !== $lien && null === Kinyan_Client::api_depuis_lien( $lien ) ) {
			WC_Admin_Settings::add_error( __( 'Le lien de l\'espace Kinyan doit ressembler à https://verifie.leonelmaken.com/b/abcdefgh23', 'kinyan-paiement' ) );
		}
		if ( ! in_array( get_woocommerce_currency(), self::DEVISES, true ) ) {
			WC_Admin_Settings::add_error( __( 'Kinyan ne s\'affiche que si la devise de la boutique est le franc CFA (XAF ou XOF).', 'kinyan-paiement' ) );
		}
		return $ok;
	}

	public static function client() {
		$reglages = get_option( 'woocommerce_kinyan_settings', array() );
		return new Kinyan_Client( isset( $reglages['lien'] ) ? $reglages['lien'] : '', isset( $reglages['code'] ) ? $reglages['code'] : '' );
	}

	public function is_available() {
		return parent::is_available()
			&& in_array( get_woocommerce_currency(), self::DEVISES, true )
			&& self::client()->pret()
			&& ( '' !== trim( $this->get_option( 'numero_mtn' ) ) || '' !== trim( $this->get_option( 'numero_om' ) ) );
	}

	/** Montant attendu, en unités entières de franc CFA (0 décimale). */
	public static function montant( $total ) {
		return (string) (int) round( (float) $total );
	}

	/** Consignes de paiement, réutilisées par la caisse classique et la caisse en blocs. */
	public function consignes( $total ) {
		$lignes = array();
		$mtn    = trim( $this->get_option( 'numero_mtn' ) );
		$om     = trim( $this->get_option( 'numero_om' ) );
		if ( '' !== $mtn ) {
			/* translators: %s: numéro */
			$lignes[] = sprintf( __( 'MTN MoMo : envoie au %s (code *126#)', 'kinyan-paiement' ), $mtn );
		}
		if ( '' !== $om ) {
			/* translators: %s: numéro */
			$lignes[] = sprintf( __( 'Orange Money : envoie au %s (code #150#)', 'kinyan-paiement' ), $om );
		}
		return array(
			'montant' => self::montant( $total ),
			'lignes'  => $lignes,
			'nom'     => trim( $this->get_option( 'nom_compte' ) ),
		);
	}

	public function payment_fields() {
		$c = $this->consignes( WC()->cart ? WC()->cart->get_total( 'edit' ) : 0 );
		if ( $this->description ) {
			echo wpautop( wp_kses_post( $this->description ) );
		}
		echo '<p><strong>' . esc_html( sprintf( __( 'Montant exact à envoyer : %s FCFA', 'kinyan-paiement' ), number_format_i18n( (int) $c['montant'] ) ) ) . '</strong></p><ul>';
		foreach ( $c['lignes'] as $l ) {
			echo '<li>' . esc_html( $l ) . '</li>';
		}
		echo '</ul>';
		if ( $c['nom'] ) {
			echo '<p>' . esc_html( sprintf( __( 'Nom du titulaire : %s', 'kinyan-paiement' ), $c['nom'] ) ) . '</p>';
		}
		echo '<p class="form-row form-row-wide"><label for="kinyan_reference">' . esc_html__( 'ID de transaction (dans ton SMS de confirmation)', 'kinyan-paiement' ) . ' <span class="required">*</span></label>';
		echo '<input id="kinyan_reference" name="kinyan_reference" type="text" class="input-text" autocomplete="off" maxlength="40" placeholder="20014285682"></p>';
	}

	public static function nettoyer( $ref ) {
		return strtoupper( preg_replace( '/[^A-Za-z0-9.\-]/', '', (string) $ref ) );
	}

	private static function reference_postee() {
		// phpcs:ignore WordPress.Security.NonceVerification.Missing -- vérifié par WooCommerce (caisse).
		return isset( $_POST['kinyan_reference'] ) ? self::nettoyer( wp_unslash( $_POST['kinyan_reference'] ) ) : '';
	}

	public function validate_fields() {
		$ref = self::reference_postee();
		if ( strlen( $ref ) < 6 ) {
			wc_add_notice( __( 'Colle l\'ID de transaction de ton SMS de paiement (au moins 6 caractères).', 'kinyan-paiement' ), 'error' );
			return false;
		}
		return true;
	}

	/** Un même ID ne peut pas servir à deux commandes de la boutique (Kinyan le bloque aussi de son côté). */
	private static function deja_utilise( $ref, $order_id ) {
		$autres = wc_get_orders( array(
			'limit'      => 1,
			'return'     => 'ids',
			'exclude'    => array( $order_id ),
			'meta_key'   => '_kinyan_reference', // phpcs:ignore WordPress.DB.SlowDBQuery
			'meta_value' => $ref,                // phpcs:ignore WordPress.DB.SlowDBQuery
			'status'     => array( 'wc-processing', 'wc-completed', 'wc-on-hold' ),
		) );
		return ! empty( $autres );
	}

	public function process_payment( $order_id ) {
		$order = wc_get_order( $order_id );
		$ref   = self::reference_postee();
		if ( strlen( $ref ) < 6 ) {
			wc_add_notice( __( 'ID de transaction manquant.', 'kinyan-paiement' ), 'error' );
			return array( 'result' => 'failure' );
		}
		if ( self::deja_utilise( $ref, $order_id ) ) {
			wc_add_notice( __( 'Cet ID de transaction a déjà servi pour une autre commande.', 'kinyan-paiement' ), 'error' );
			return array( 'result' => 'failure' );
		}
		$order->update_meta_data( '_kinyan_reference', $ref );
		$order->save();

		$r = self::client()->verifier( $ref, self::montant( $order->get_total() ), $order->get_currency(), 'woo-' . $order->get_order_number() );
		/* translators: 1: verdict, 2: raison, 3: ID */
		$order->add_order_note( sprintf( __( 'Kinyan : %1$s — %2$s (ID %3$s)', 'kinyan-paiement' ), $r['verdict'], $r['raison'], $ref ) );

		if ( 'NE_PAS_LIVRER' === $r['verdict'] ) {
			$order->delete_meta_data( '_kinyan_reference' );
			$order->save();
			wc_add_notice( $r['raison'] ? $r['raison'] : __( 'Paiement non valable.', 'kinyan-paiement' ), 'error' );
			return array( 'result' => 'failure' );
		}

		if ( 'LIVRER' === $r['verdict'] ) {
			$order->payment_complete( $ref );
		} else {
			$order->update_status( 'on-hold', __( 'Paiement Mobile Money pas encore confirmé : Kinyan revérifie toutes les 5 minutes.', 'kinyan-paiement' ) );
			self::planifier( $order_id, 1 );
		}
		if ( WC()->cart ) {
			WC()->cart->empty_cart();
		}
		return array( 'result' => 'success', 'redirect' => $this->get_return_url( $order ) );
	}

	public static function planifier( $order_id, $essai ) {
		if ( ! wp_next_scheduled( 'kinyan_reverifier', array( (int) $order_id, (int) $essai ) ) ) {
			wp_schedule_single_event( time() + self::PAUSE_SECONDES, 'kinyan_reverifier', array( (int) $order_id, (int) $essai ) );
		}
	}

	/** Revérifie une commande en attente (tâche planifiée ou bouton de l'admin). */
	public static function reverifier( $order_id, $essai = 0, $manuel = false ) {
		$order = wc_get_order( $order_id );
		if ( ! $order || 'kinyan' !== $order->get_payment_method() || ! $order->has_status( array( 'on-hold', 'pending' ) ) ) {
			return;
		}
		$ref = (string) $order->get_meta( '_kinyan_reference' );
		if ( '' === $ref ) {
			return;
		}
		$r = self::client()->verifier( $ref, self::montant( $order->get_total() ), $order->get_currency(), 'woo-' . $order->get_order_number() );
		if ( 'LIVRER' === $r['verdict'] ) {
			$order->add_order_note( sprintf( __( 'Kinyan : paiement confirmé — %s', 'kinyan-paiement' ), $r['raison'] ) );
			$order->payment_complete( $ref );
		} elseif ( 'NE_PAS_LIVRER' === $r['verdict'] ) {
			$order->update_status( 'failed', sprintf( __( 'Kinyan : paiement refusé — %s', 'kinyan-paiement' ), $r['raison'] ) );
		} elseif ( $manuel ) {
			$order->add_order_note( sprintf( __( 'Kinyan : toujours en attente — %s', 'kinyan-paiement' ), $r['raison'] ) );
		} elseif ( $essai < self::ESSAIS_MAX ) {
			self::planifier( $order_id, $essai + 1 );
		} else {
			$order->add_order_note( __( 'Kinyan : paiement toujours pas confirmé après 1 heure. Importe ton relevé dans ton espace Kinyan, puis clique « Revérifier le paiement avec Kinyan ».', 'kinyan-paiement' ) );
		}
	}

	public function message_merci( $order_id ) {
		$order = wc_get_order( $order_id );
		if ( ! $order ) {
			return;
		}
		if ( $order->has_status( 'on-hold' ) ) {
			echo '<p><strong>' . esc_html__( 'Paiement en cours de confirmation.', 'kinyan-paiement' ) . '</strong> ' . esc_html__( 'Ta commande sera validée automatiquement dès que le paiement est arrivé sur le compte du vendeur, en général sous quelques minutes.', 'kinyan-paiement' ) . '</p>';
		} elseif ( $order->is_paid() ) {
			echo '<p><strong>' . esc_html__( 'Paiement Mobile Money confirmé.', 'kinyan-paiement' ) . '</strong></p>';
		}
	}
}

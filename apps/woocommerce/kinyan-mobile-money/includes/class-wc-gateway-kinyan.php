<?php
/**
 * "Mobile Money verified by Kinyan" payment gateway.
 *
 * The customer sends the amount by MTN MoMo or Orange Money, then pastes the transaction ID from their SMS.
 *   LIVRER        → order paid (Processing), automatically.
 *   ATTENDRE      → order On hold; re-checked every 5 minutes for 1 hour, then every hour, then cancelled
 *                   (stock restored) after the delay chosen by the merchant (2 hours by default).
 *                   Re-checks run with Action Scheduler (shipped with WooCommerce), visible in
 *                   Tools > Scheduled Actions. If the merchant's phone stops forwarding SMS while orders
 *                   wait, the store admin gets an email and a warning in the dashboard.
 *   NE_PAS_LIVRER → the order is not confirmed. The customer sees one neutral message, whatever the reason:
 *                   telling a stranger "amount too low" or "already used" would reveal that the ID exists.
 *                   The exact reason goes into the order note, for the merchant.
 *
 * The customer also gives the last 4 digits of the number they paid from. Kinyan compares them with the
 * merchant's SMS: a guessed or stolen ID is refused without being used up.
 */

defined( 'ABSPATH' ) || exit;

class WC_Gateway_Kinyan extends WC_Payment_Gateway {

	const CURRENCIES     = array( 'XAF', 'XOF' );
	const FAST_TRIES     = 12;   // 12 × 5 minutes = 1 hour
	const FAST_PAUSE     = 300;
	const SLOW_PAUSE     = 3600;
	const MAX_REFUSALS   = 5;    // unconfirmed IDs per customer connection and per hour
	const GROUP          = 'kinyan-mobile-money';
	const SILENT_AFTER   = 3600; // phone considered silent after 1 hour without SMS…
	const WAITING_AFTER  = 1800; // …while an order has been waiting for 30 minutes
	const STUCK_AFTER    = 900;  // a payment still unconfirmed after 15 minutes is flagged to the store
	const INCIDENT_COUNT = 5;    // 5 orders starting to wait…
	const INCIDENT_SPAN  = 600;  // …within 10 minutes = probable outage, one grouped alert
	const INCIDENT_HOLD  = 3600; // an outage is considered over 1 hour after the last sign of it
	const GRACE_MAX      = 86400; // during an outage, cancellation is postponed by up to 24 hours

	public function __construct() {
		$this->id                 = 'kinyan';
		$this->method_title       = __( 'Mobile Money verified by Kinyan', 'kinyan-mobile-money' );
		$this->method_description = __( 'The customer pays by MTN MoMo or Orange Money and pastes the transaction ID from their SMS. Kinyan checks on your account that the money really arrived before the order is confirmed.', 'kinyan-mobile-money' );
		$this->has_fields         = true;
		$this->supports           = array( 'products' );

		$this->init_form_fields();
		$this->init_settings();

		$this->title       = $this->get_option( 'title' );
		$this->description = $this->get_option( 'description' );
		$this->enabled     = $this->get_option( 'enabled' );

		add_action( 'woocommerce_update_options_payment_gateways_' . $this->id, array( $this, 'process_admin_options' ) );
		add_action( 'woocommerce_thankyou_' . $this->id, array( $this, 'thankyou_message' ) );
		add_action( 'woocommerce_view_order', array( $this, 'thankyou_message' ), 5 );
	}

	public function init_form_fields() {
		$this->form_fields = array(
			'enabled'     => array(
				'title'   => __( 'Enable', 'kinyan-mobile-money' ),
				'type'    => 'checkbox',
				'label'   => __( 'Offer verified Mobile Money payment', 'kinyan-mobile-money' ),
				'default' => 'no',
			),
			'title'       => array(
				'title'   => __( 'Title shown to customers', 'kinyan-mobile-money' ),
				'type'    => 'text',
				'default' => __( 'Mobile Money (MTN MoMo, Orange Money)', 'kinyan-mobile-money' ),
			),
			'description' => array(
				'title'   => __( 'Description', 'kinyan-mobile-money' ),
				'type'    => 'textarea',
				'default' => __( 'Pay from your phone, then paste the transaction ID from your confirmation SMS. Your order is confirmed as soon as the payment has arrived.', 'kinyan-mobile-money' ),
			),
			'numero_mtn'  => array(
				'title'       => __( 'MTN MoMo number receiving payments', 'kinyan-mobile-money' ),
				'type'        => 'text',
				'description' => __( 'Leave empty if you do not accept MTN.', 'kinyan-mobile-money' ),
				'placeholder' => '6XX XX XX XX',
			),
			'numero_om'   => array(
				'title'       => __( 'Orange Money number receiving payments', 'kinyan-mobile-money' ),
				'type'        => 'text',
				'description' => __( 'Leave empty if you do not accept Orange Money.', 'kinyan-mobile-money' ),
				'placeholder' => '69X XX XX XX',
			),
			'ussd_mtn'    => array(
				'title'       => __( 'MTN MoMo code to dial', 'kinyan-mobile-money' ),
				'type'        => 'text',
				'default'     => '*126#',
				'description' => __( 'Shown to the customer with a button that opens their phone dialer. Cameroon: *126#.', 'kinyan-mobile-money' ),
			),
			'ussd_om'     => array(
				'title'       => __( 'Orange Money code to dial', 'kinyan-mobile-money' ),
				'type'        => 'text',
				'default'     => '#150#',
				'description' => __( 'Cameroon: #150#. Change it if your Orange Money is in another country.', 'kinyan-mobile-money' ),
			),
			'nom_compte'  => array(
				'title'       => __( 'Account holder name', 'kinyan-mobile-money' ),
				'type'        => 'text',
				'description' => __( 'The name customers see while paying: they compare it before confirming.', 'kinyan-mobile-money' ),
			),
			'lien'        => array(
				'title'       => __( 'Your Kinyan space link', 'kinyan-mobile-money' ),
				'type'        => 'text',
				'description' => __( 'For example https://verifie.leonelmaken.com/b/abcdefgh23. Create your space for free on verifie.leonelmaken.com.', 'kinyan-mobile-money' ),
			),
			'code'        => array(
				'title'       => __( 'API key', 'kinyan-mobile-money' ),
				'type'        => 'password',
				'description' => __( 'Create it in your Kinyan space, under "Key for your site". It can only verify payments: if this site is ever hacked, revoke it there and your codes stay safe. It is never shown to customers.', 'kinyan-mobile-money' ),
				'placeholder' => 'kny_…',
			),
			'annuler'     => array(
				'title'             => __( 'Cancel unpaid orders after (hours)', 'kinyan-mobile-money' ),
				'type'              => 'number',
				'default'           => '2',
				'custom_attributes' => array( 'min' => 1, 'max' => 168, 'step' => 1 ),
				'description'       => __( 'An order still unconfirmed after this delay is cancelled and its stock restored. Keep it short: a waiting order holds the stock.', 'kinyan-mobile-money' ),
			),
		);
	}

	/** After saving: validate the link and test the connection with the API key. */
	public function process_admin_options() {
		$saved = parent::process_admin_options();
		$this->init_settings();
		if ( ! in_array( get_woocommerce_currency(), self::CURRENCIES, true ) ) {
			WC_Admin_Settings::add_error( __( 'Kinyan is only offered when the store currency is the CFA franc (XAF or XOF).', 'kinyan-mobile-money' ) );
		}
		$link = $this->get_option( 'lien' );
		if ( '' === $link ) {
			return $saved;
		}
		if ( null === Kinyan_Client::api_from_link( $link ) ) {
			WC_Admin_Settings::add_error( __( 'The Kinyan space link must look like https://verifie.leonelmaken.com/b/abcdefgh23', 'kinyan-mobile-money' ) );
			return $saved;
		}
		if ( '' !== $this->get_option( 'code' ) ) {
			if ( 0 !== strpos( $this->get_option( 'code' ), 'kny_' ) ) {
				WC_Admin_Settings::add_message( __( 'You are using the store code. Prefer an API key (kny_…), created in your Kinyan space: it can only verify and can be revoked.', 'kinyan-mobile-money' ) );
			}
			$r = self::client()->verify( 'KINYANTEST01', '1', 'XAF', 'test-woocommerce' );
			if ( 200 === $r['http'] ) {
				WC_Admin_Settings::add_message( __( 'Connection to Kinyan OK.', 'kinyan-mobile-money' ) );
			} elseif ( 401 === $r['http'] ) {
				WC_Admin_Settings::add_error( __( 'Kinyan refused the API key. Check it, or create a new one in your Kinyan space.', 'kinyan-mobile-money' ) );
			} elseif ( 404 === $r['http'] ) {
				WC_Admin_Settings::add_error( __( 'Kinyan space not found. Check the link.', 'kinyan-mobile-money' ) );
			} else {
				/* translators: %s: reason given by Kinyan */
				WC_Admin_Settings::add_error( sprintf( __( 'Kinyan could not be tested: %s', 'kinyan-mobile-money' ), $r['raison'] ) );
			}
		}
		return $saved;
	}

	public static function settings() {
		return get_option( 'woocommerce_kinyan_settings', array() );
	}

	public static function client() {
		$s = self::settings();
		return new Kinyan_Client( isset( $s['lien'] ) ? $s['lien'] : '', isset( $s['code'] ) ? $s['code'] : '' );
	}

	public function is_available() {
		return parent::is_available()
			&& in_array( get_woocommerce_currency(), self::CURRENCIES, true )
			&& self::client()->ready()
			&& ( '' !== trim( $this->get_option( 'numero_mtn' ) ) || '' !== trim( $this->get_option( 'numero_om' ) ) );
	}

	/** Expected amount in whole CFA francs (no decimals). */
	public static function amount( $total ) {
		return (string) (int) round( (float) $total );
	}

	/** A USSD code as a tel: link (# must be encoded, or the dialer drops everything after it). */
	public static function tel_link( $code ) {
		$code = preg_replace( '/[^0-9*#]/', '', (string) $code );
		return '' === $code ? '' : 'tel:' . str_replace( '#', '%23', $code );
	}

	/** Payment instructions, shared by the classic and the block checkout: one entry per operator the store accepts. */
	public function instructions( $total ) {
		$ops = array();
		foreach ( array(
			array( 'MTN MoMo', 'numero_mtn', 'ussd_mtn', '*126#' ),
			array( 'Orange Money', 'numero_om', 'ussd_om', '#150#' ),
		) as $o ) {
			$number = trim( $this->get_option( $o[1] ) );
			if ( '' === $number ) {
				continue;
			}
			$code  = preg_replace( '/[^0-9*#]/', '', (string) $this->get_option( $o[2], $o[3] ) );
			$ops[] = array( 'name' => $o[0], 'number' => $number, 'ussd' => $code, 'tel' => self::tel_link( $code ) );
		}
		return array( 'amount' => self::amount( $total ), 'operators' => $ops, 'holder' => trim( $this->get_option( 'nom_compte' ) ) );
	}

	public function payment_fields() {
		$c = $this->instructions( WC()->cart ? WC()->cart->get_total( 'edit' ) : 0 );
		if ( $this->description ) {
			echo wp_kses_post( wpautop( $this->description ) );
		}
		/* translators: %s: amount in CFA francs */
		echo '<p><strong>' . esc_html( sprintf( __( 'Exact amount to send: %s FCFA', 'kinyan-mobile-money' ), number_format_i18n( (int) $c['amount'] ) ) ) . '</strong></p><ul class="kinyan-operators">';
		foreach ( $c['operators'] as $op ) {
			/* translators: 1: operator name, 2: phone number */
			echo '<li>' . esc_html( sprintf( __( '%1$s: send to %2$s', 'kinyan-mobile-money' ), $op['name'], $op['number'] ) );
			if ( $op['tel'] ) {
				/* translators: %s: USSD code such as *126# */
				echo ' <a class="button" href="' . esc_url( $op['tel'], array( 'tel' ) ) . '">' . esc_html( sprintf( __( 'Dial %s', 'kinyan-mobile-money' ), $op['ussd'] ) ) . '</a>';
			}
			echo '</li>';
		}
		echo '</ul>';
		if ( $c['holder'] ) {
			/* translators: %s: account holder name */
			echo '<p>' . esc_html( sprintf( __( 'Account holder: %s', 'kinyan-mobile-money' ), $c['holder'] ) ) . '</p>';
		}
		echo '<p class="form-row form-row-wide"><label for="kinyan_reference">' . esc_html__( 'Transaction ID, or paste your whole confirmation SMS', 'kinyan-mobile-money' ) . ' <span class="required">*</span></label>';
		echo '<input id="kinyan_reference" name="kinyan_reference" type="text" class="input-text" autocomplete="off" maxlength="600" placeholder="20014285682"></p>';
		echo '<p class="form-row form-row-wide"><label for="kinyan_payer">' . esc_html__( 'Last 4 digits of the number you paid from', 'kinyan-mobile-money' ) . ' <span class="required">*</span></label>';
		echo '<input id="kinyan_payer" name="kinyan_payer" type="text" class="input-text" inputmode="numeric" autocomplete="off" maxlength="4" pattern="[0-9]{4}" placeholder="1234"></p>';
	}

	/** One message for every refusal: the customer must not learn whether an ID exists or how much it was. */
	public static function neutral_refusal() {
		return __( 'This payment could not be matched to your order. Check the transaction ID, the last 4 digits of your number and the amount sent. If you have paid, contact the store.', 'kinyan-mobile-money' );
	}

	/**
	 * The customer may paste the whole SMS: take the transaction ID out of it.
	 * Same rule as idDepuisTexte() in Kinyan (src/sms.mjs) and in assets/blocks.js.
	 */
	public static function id_from_text( $text ) {
		$t = trim( preg_replace( '/\s+/u', ' ', (string) $text ) );
		if ( '' === $t ) {
			return '';
		}
		if ( preg_match( '/(?:financial\s+transaction\s+id|transaction\s*id|id\s*(?:de\s*)?(?:la\s*)?transaction|txn\s*id|trans\.?\s*id|r[ée]f(?:[ée]rence)?)\s*[:#.]?\s*([A-Z0-9][A-Z0-9.\-]{5,29})/iu', $t, $m ) ) {
			return rtrim( $m[1], '.-' );
		}
		if ( strlen( $t ) <= 40 && false === strpos( $t, ' ' ) ) {
			return $t;
		}
		if ( preg_match_all( '/\d{9,15}/', $t, $all ) ) {
			foreach ( $all[0] as $n ) {
				if ( ! preg_match( '/^(?:237)?6\d{8}$/', $n ) ) {
					return $n;
				}
			}
		}
		return '';
	}

	public static function clean( $ref ) {
		return strtoupper( preg_replace( '/[^A-Za-z0-9.\-]/', '', (string) $ref ) );
	}

	private static function posted_payer() {
		// phpcs:ignore WordPress.Security.NonceVerification.Missing -- the checkout nonce is verified by WooCommerce.
		$v = isset( $_POST['kinyan_payer'] ) ? preg_replace( '/\D/', '', sanitize_text_field( wp_unslash( $_POST['kinyan_payer'] ) ) ) : '';
		return substr( $v, -4 );
	}

	private static function posted_reference() {
		// phpcs:ignore WordPress.Security.NonceVerification.Missing -- the checkout nonce is verified by WooCommerce.
		return isset( $_POST['kinyan_reference'] ) ? self::clean( self::id_from_text( sanitize_text_field( wp_unslash( $_POST['kinyan_reference'] ) ) ) ) : '';
	}

	public function validate_fields() {
		if ( strlen( self::posted_reference() ) < 6 ) {
			wc_add_notice( __( 'Paste the transaction ID from your payment SMS (at least 6 characters).', 'kinyan-mobile-money' ), 'error' );
			return false;
		}
		if ( 4 !== strlen( self::posted_payer() ) ) {
			wc_add_notice( __( 'Enter the last 4 digits of the phone number you paid from.', 'kinyan-mobile-money' ), 'error' );
			return false;
		}
		return true;
	}

	/** Brake against guessing: unconfirmed IDs counted per customer connection, per hour. */
	private static function refusal_key() {
		// Only the address seen by the server: forwarding headers can be set by the client.
		$ip = isset( $_SERVER['REMOTE_ADDR'] ) ? sanitize_text_field( wp_unslash( $_SERVER['REMOTE_ADDR'] ) ) : '';
		/**
		 * Sites behind a trusted reverse proxy (Cloudflare, load balancer) can return the real visitor address here.
		 *
		 * @param string $ip Address seen by the server.
		 */
		$ip = (string) apply_filters( 'kinyan_mm_client_ip', $ip );
		return 'kinyan_mm_rf_' . md5( $ip . wp_salt( 'nonce' ) );
	}

	private static function too_many_refusals() {
		return (int) get_transient( self::refusal_key() ) >= self::MAX_REFUSALS;
	}

	private static function count_refusal() {
		$key = self::refusal_key();
		set_transient( $key, (int) get_transient( $key ) + 1, HOUR_IN_SECONDS );
	}

	/** The same ID cannot pay two orders of this store (Kinyan blocks it too). */
	private static function already_used( $ref, $order_id ) {
		$others = wc_get_orders( array(
			'limit'      => 2,
			'return'     => 'ids',
			'meta_key'   => '_kinyan_reference', // phpcs:ignore WordPress.DB.SlowDBQuery
			'meta_value' => $ref,                // phpcs:ignore WordPress.DB.SlowDBQuery
			'status'     => array( 'wc-processing', 'wc-completed', 'wc-on-hold' ),
		) );
		return ! empty( array_diff( $others, array( (int) $order_id ) ) );
	}

	public function process_payment( $order_id ) {
		$order = wc_get_order( $order_id );
		$ref   = self::posted_reference();
		$payer = self::posted_payer();
		if ( self::too_many_refusals() ) {
			wc_add_notice( __( 'Too many wrong transaction IDs. Please wait an hour or contact the store.', 'kinyan-mobile-money' ), 'error' );
			return array( 'result' => 'failure' );
		}
		if ( strlen( $ref ) < 6 || 4 !== strlen( $payer ) ) {
			wc_add_notice( __( 'Transaction ID or payer digits missing.', 'kinyan-mobile-money' ), 'error' );
			return array( 'result' => 'failure' );
		}
		if ( self::already_used( $ref, $order_id ) ) {
			self::count_refusal();
			/* translators: %s: transaction ID */
			$order->add_order_note( sprintf( __( 'Kinyan: ID %s refused, already used for another order of this store.', 'kinyan-mobile-money' ), $ref ) );
			wc_add_notice( self::neutral_refusal(), 'error' );
			return array( 'result' => 'failure' );
		}
		$order->update_meta_data( '_kinyan_reference', $ref );
		$order->update_meta_data( '_kinyan_payer4', $payer );
		$order->save();

		$r = self::client()->verify( $ref, self::amount( $order->get_total() ), $order->get_currency(), 'woo-' . $order->get_order_number(), $payer );
		/* translators: 1: Kinyan verdict, 2: reason, 3: transaction ID */
		$order->add_order_note( sprintf( __( 'Kinyan: %1$s — %2$s (ID %3$s)', 'kinyan-mobile-money' ), $r['verdict'], $r['raison'], $ref ) );

		if ( 'NE_PAS_LIVRER' === $r['verdict'] ) {
			self::count_refusal();
			$order->delete_meta_data( '_kinyan_reference' );
			$order->delete_meta_data( '_kinyan_payer4' );
			$order->save();
			wc_add_notice( self::neutral_refusal(), 'error' );
			return array( 'result' => 'failure' );
		}

		if ( 'LIVRER' === $r['verdict'] ) {
			$order->payment_complete( $ref );
		} else {
			// An unknown ID also counts: otherwise random IDs would pile up orders on hold and lock the stock.
			self::count_refusal();
			$order->update_status( 'on-hold', __( 'Mobile Money payment not confirmed yet: Kinyan checks again automatically.', 'kinyan-mobile-money' ) );
			$order->update_meta_data( '_kinyan_since', time() );
			self::note_unreachable( $order, $r );
			$order->save();
			self::track_wait();
			self::schedule( $order_id, 1, self::FAST_PAUSE );
		}
		if ( WC()->cart ) {
			WC()->cart->empty_cart();
		}
		return array( 'result' => 'success', 'redirect' => $this->get_return_url( $order ) );
	}

	/** Action Scheduler when available (more reliable, with logs and retries), WP-Cron otherwise. */
	public static function schedule( $order_id, $try, $delay ) {
		$args = array( (int) $order_id, (int) $try );
		if ( function_exists( 'as_schedule_single_action' ) ) {
			if ( ! as_has_scheduled_action( 'kinyan_mm_recheck', $args, self::GROUP ) ) {
				as_schedule_single_action( time() + $delay, 'kinyan_mm_recheck', $args, self::GROUP );
			}
			return;
		}
		if ( ! wp_next_scheduled( 'kinyan_mm_recheck', $args ) ) {
			wp_schedule_single_event( time() + $delay, 'kinyan_mm_recheck', $args );
		}
	}

	/**
	 * Orders wait, and the merchant's phone has forwarded no SMS for a while: it may be off, out of battery
	 * or offline. Warn the store admin (email at most every 6 hours, plus a dashboard notice).
	 */
	private static function watch_phone( $order, $r ) {
		if ( empty( $r['sms_actif'] ) ) {
			return;
		}
		$last  = '' !== $r['dernier_sms'] ? (int) strtotime( $r['dernier_sms'] ) : 0;
		$since = (int) $order->get_meta( '_kinyan_since' );
		$now   = time();
		if ( $last > (int) get_option( 'kinyan_mm_silent', 0 ) ) {
			delete_option( 'kinyan_mm_silent' );   // the phone spoke again
		}
		if ( ! $since || $now - $since < self::WAITING_AFTER || $last >= $since || $now - $last < self::SILENT_AFTER ) {
			return;
		}
		update_option( 'kinyan_mm_silent', $now, false );
		if ( false !== get_transient( 'kinyan_mm_silent_mail' ) ) {
			return;
		}
		set_transient( 'kinyan_mm_silent_mail', 1, 6 * HOUR_IN_SECONDS );
		$when = $last ? wp_date( get_option( 'date_format' ) . ' ' . get_option( 'time_format' ), $last ) : __( 'never', 'kinyan-mobile-money' );
		/* translators: %s: site name */
		$subject = sprintf( __( '[%s] Mobile Money: your phone has stopped forwarding SMS', 'kinyan-mobile-money' ), wp_specialchars_decode( get_bloginfo( 'name' ), ENT_QUOTES ) );
		/* translators: 1: date of the last SMS received, 2: order number */
		$body = sprintf( __( "Orders are waiting for their Mobile Money payment, but the phone that forwards your payment SMS to Kinyan has sent nothing since: %1\$s.\n\nCheck that the phone is on, charged, connected to the internet, and that the SMS forwarding app is running.\n\nOldest waiting order: #%2\$s.", 'kinyan-mobile-money' ), $when, $order->get_order_number() );
		wp_mail( get_option( 'admin_email' ), $subject, $body );
		/* translators: %s: date of the last SMS received */
		$order->add_order_note( sprintf( __( 'Kinyan: no SMS forwarded by the merchant phone since %s. Store admin warned.', 'kinyan-mobile-money' ), $when ) );
	}

	/** Kinyan itself could not answer (network error, server error, unreadable answer). */
	private static function unreachable( $r ) {
		return 'ATTENDRE' === $r['verdict'] && ( 0 === (int) $r['http'] || (int) $r['http'] >= 500 );
	}

	private static function note_unreachable( $order, $r ) {
		if ( self::unreachable( $r ) ) {
			$order->update_meta_data( '_kinyan_unreachable', time() );
		}
	}

	/** An outage is suspected: Kinyan unreachable for this order recently, or many orders waiting at once. */
	private static function outage_suspected( $order ) {
		$last = (int) $order->get_meta( '_kinyan_unreachable' );
		return ( $last && time() - $last < self::INCIDENT_HOLD ) || self::incident_active();
	}

	public static function incident_active() {
		$t = (int) get_option( 'kinyan_mm_incident', 0 );
		return $t && time() - $t < self::INCIDENT_HOLD;
	}

	/**
	 * Each new waiting order is recorded. Many of them within a few minutes usually means an outage
	 * (operator network, aggregator, or Kinyan): one grouped alert instead of one per order.
	 */
	private static function track_wait() {
		$now   = time();
		$waits = array_filter( (array) get_option( 'kinyan_mm_waits', array() ), function ( $t ) use ( $now ) {
			return $now - (int) $t < self::INCIDENT_SPAN;
		} );
		$waits[] = $now;
		update_option( 'kinyan_mm_waits', array_values( $waits ), false );
		if ( count( $waits ) < self::INCIDENT_COUNT ) {
			return;
		}
		update_option( 'kinyan_mm_incident', $now, false );
		if ( false !== get_transient( 'kinyan_mm_incident_mail' ) ) {
			return;
		}
		set_transient( 'kinyan_mm_incident_mail', 1, HOUR_IN_SECONDS );
		/* translators: %s: site name */
		$subject = sprintf( __( '[%s] Mobile Money: probable payment outage', 'kinyan-mobile-money' ), wp_specialchars_decode( get_bloginfo( 'name' ), ENT_QUOTES ) );
		/* translators: 1: number of orders, 2: number of minutes */
		$body = sprintf( __( "%1\$d orders started waiting for their Mobile Money payment within %2\$d minutes. This usually means an outage (operator network, payment aggregator or Kinyan).\n\nKinyan keeps checking these orders automatically and will not cancel them while the outage lasts. You will not receive one email per order.\n\nSee the orders On hold in WooCommerce > Orders.", 'kinyan-mobile-money' ), count( $waits ), (int) ( self::INCIDENT_SPAN / 60 ) );
		wp_mail( get_option( 'admin_email' ), $subject, $body );
	}

	/**
	 * A payment still unconfirmed after 15 minutes is flagged once in the order note. Outside an outage,
	 * the store admin also gets an email (at most one every 15 minutes, so a busy store is not flooded).
	 */
	private static function flag_stuck( $order, $r ) {
		$since = (int) $order->get_meta( '_kinyan_since' );
		if ( ! $since || time() - $since < self::STUCK_AFTER || $order->get_meta( '_kinyan_stuck' ) ) {
			return;
		}
		$order->update_meta_data( '_kinyan_stuck', time() );
		/* translators: 1: transaction ID, 2: last reason given by Kinyan */
		$order->add_order_note( sprintf( __( 'Kinyan: payment still unconfirmed after 15 minutes (ID %1$s). Last check: %2$s. Kinyan keeps checking automatically; you can also check your Mobile Money account and use "Re-check payment with Kinyan".', 'kinyan-mobile-money' ), (string) $order->get_meta( '_kinyan_reference' ), $r['raison'] ) );
		$order->save();
		if ( self::outage_suspected( $order ) || false !== get_transient( 'kinyan_mm_stuck_mail' ) ) {
			return;
		}
		set_transient( 'kinyan_mm_stuck_mail', 1, 15 * MINUTE_IN_SECONDS );
		/* translators: 1: site name, 2: order number */
		$subject = sprintf( __( '[%1$s] Mobile Money: order #%2$s still waiting for its payment', 'kinyan-mobile-money' ), wp_specialchars_decode( get_bloginfo( 'name' ), ENT_QUOTES ), $order->get_order_number() );
		/* translators: 1: order number, 2: transaction ID, 3: last reason given by Kinyan */
		$body = sprintf( __( "Order #%1\$s has been waiting for its Mobile Money payment for more than 15 minutes.\n\nTransaction ID given by the customer: %2\$s\nLast check: %3\$s\n\nKinyan keeps checking automatically. If the customer insists they paid, look for this ID in your Mobile Money account, then use \"Re-check payment with Kinyan\" in the order actions.", 'kinyan-mobile-money' ), $order->get_order_number(), (string) $order->get_meta( '_kinyan_reference' ), $r['raison'] );
		wp_mail( get_option( 'admin_email' ), $subject, $body );
	}

	/** Dashboard warning while the phone is silent. */
	public static function admin_notice() {
		if ( self::incident_active() && current_user_can( 'manage_woocommerce' ) ) {
			echo '<div class="notice notice-warning"><p><strong>' . esc_html__( 'Mobile Money (Kinyan):', 'kinyan-mobile-money' ) . '</strong> '
				. esc_html__( 'probable payment outage. Many orders are waiting for their payment. Kinyan keeps checking them and will not cancel them while the outage lasts.', 'kinyan-mobile-money' ) . '</p></div>';
		}
		$t = (int) get_option( 'kinyan_mm_silent', 0 );
		if ( ! $t || time() - $t > 12 * HOUR_IN_SECONDS || ! current_user_can( 'manage_woocommerce' ) ) {
			return;
		}
		echo '<div class="notice notice-warning"><p><strong>' . esc_html__( 'Mobile Money (Kinyan):', 'kinyan-mobile-money' ) . '</strong> '
			. esc_html__( 'orders are waiting and your phone has not forwarded any payment SMS for over an hour. Check that it is on, connected, and that the SMS forwarding app is running.', 'kinyan-mobile-money' ) . '</p></div>';
	}

	/** Re-checks an order waiting for payment (scheduled task, customer page view, or admin button). */
	public static function recheck( $order_id, $try = 0, $manual = false ) {
		$order = wc_get_order( $order_id );
		if ( ! $order || 'kinyan' !== $order->get_payment_method() || ! $order->has_status( array( 'on-hold', 'pending' ) ) ) {
			return;
		}
		$ref = (string) $order->get_meta( '_kinyan_reference' );
		if ( '' === $ref ) {
			return;
		}
		$r = self::client()->verify( $ref, self::amount( $order->get_total() ), $order->get_currency(), 'woo-' . $order->get_order_number(), (string) $order->get_meta( '_kinyan_payer4' ) );
		if ( 'LIVRER' === $r['verdict'] ) {
			/* translators: %s: reason given by Kinyan */
			$order->add_order_note( sprintf( __( 'Kinyan: payment confirmed — %s', 'kinyan-mobile-money' ), $r['raison'] ) );
			$order->payment_complete( $ref );
			return;
		}
		if ( 'NE_PAS_LIVRER' === $r['verdict'] ) {
			/* translators: %s: reason given by Kinyan */
			$order->update_status( 'failed', sprintf( __( 'Kinyan: payment refused — %s', 'kinyan-mobile-money' ), $r['raison'] ) );
			return;
		}
		if ( $manual ) {
			/* translators: %s: reason given by Kinyan */
			$order->add_order_note( sprintf( __( 'Kinyan: still waiting — %s', 'kinyan-mobile-money' ), $r['raison'] ) );
			return;
		}
		self::watch_phone( $order, $r );
		self::note_unreachable( $order, $r );
		$order->save();
		self::flag_stuck( $order, $r );
		$s        = self::settings();
		$hours    = max( 1, min( 168, (int) ( isset( $s['annuler'] ) ? $s['annuler'] : 2 ) ) );
		$since    = (int) $order->get_meta( '_kinyan_since' );
		$deadline = ( $since ? $since : time() ) + $hours * HOUR_IN_SECONDS;
		if ( time() >= $deadline && self::outage_suspected( $order ) && time() < $deadline + self::GRACE_MAX ) {
			if ( ! $order->get_meta( '_kinyan_grace' ) ) {
				$order->update_meta_data( '_kinyan_grace', time() );
				$order->add_order_note( __( 'Kinyan: cancellation postponed. A payment outage is suspected: the money may still arrive once the network is back. Kinyan keeps checking every hour, for up to 24 more hours.', 'kinyan-mobile-money' ) );
				$order->save();
			}
			if ( $try > 0 ) {
				self::schedule( $order_id, $try + 1, self::SLOW_PAUSE );
			}
			return;
		}
		if ( time() >= $deadline ) {
			/* translators: %d: number of hours */
			$order->update_status( 'cancelled', sprintf( __( 'Kinyan: payment still not confirmed after %d hours. Order cancelled, stock restored. If the money arrives later, Kinyan will flag it: contact the customer.', 'kinyan-mobile-money' ), $hours ) );
			return;
		}
		if ( $try > 0 ) {
			self::schedule( $order_id, $try + 1, $try < self::FAST_TRIES ? self::FAST_PAUSE : self::SLOW_PAUSE );
		}
	}

	/**
	 * Thank-you / order page: an order still on hold is re-checked when the customer looks at it
	 * (at most once a minute), so confirmation does not depend only on WP-Cron.
	 */
	public function thankyou_message( $order_id ) {
		$order = wc_get_order( $order_id );
		if ( ! $order || 'kinyan' !== $order->get_payment_method() ) {
			return;
		}
		if ( $order->has_status( 'on-hold' ) && false === get_transient( 'kinyan_mm_seen_' . $order_id ) ) {
			set_transient( 'kinyan_mm_seen_' . $order_id, 1, MINUTE_IN_SECONDS );
			self::recheck( $order_id, 0 );
			$order = wc_get_order( $order_id );
		}
		if ( $order->has_status( 'on-hold' ) ) {
			echo '<p><strong>' . esc_html__( 'Payment being confirmed.', 'kinyan-mobile-money' ) . '</strong> ' . esc_html__( 'Your order will be confirmed automatically as soon as the payment reaches the seller, usually within a few minutes. You can refresh this page.', 'kinyan-mobile-money' ) . '</p>';
		} elseif ( $order->is_paid() ) {
			echo '<p><strong>' . esc_html__( 'Mobile Money payment confirmed.', 'kinyan-mobile-money' ) . '</strong></p>';
		}
	}
}

<?php
/**
 * Talks to a shop's Kinyan space. The API key never leaves the WordPress server.
 * An API key (kny_…) can only verify payments and the merchant can revoke it; the older store code still works.
 * Rule: on outage, timeout or unreadable answer, the verdict is ATTENDRE (wait), never LIVRER (paid).
 */

defined( 'ABSPATH' ) || exit;

class Kinyan_Client {

	/** @var string|null */
	private $base;
	/** @var string */
	private $code;

	/**
	 * @param string $space_link Space link, e.g. https://verifie.leonelmaken.com/b/abcdefgh23
	 * @param string $code       API key (kny_…) or, for older setups, the store (cashier) code.
	 */
	public function __construct( $space_link, $code ) {
		$this->base = self::api_from_link( $space_link );
		$this->code = (string) $code;
	}

	/** https://host/b/<id> → https://host/api/b/<id>; null when the link is not valid. */
	public static function api_from_link( $link ) {
		$link  = trim( (string) $link );
		$local = in_array( wp_get_environment_type(), array( 'local', 'development' ), true );
		$ok    = preg_match( '#^https://[a-z0-9.-]+(?::\d+)?/b/([a-z2-9]{10})/?$#i', $link, $m )
			|| ( $local && preg_match( '#^http://(?:localhost|127\.0\.0\.1)(?::\d+)?/b/([a-z2-9]{10})/?$#i', $link, $m ) );
		if ( ! $ok ) {
			return null;
		}
		$parts = wp_parse_url( $link );
		$port  = isset( $parts['port'] ) ? ':' . $parts['port'] : '';
		return $parts['scheme'] . '://' . $parts['host'] . $port . '/api/b/' . strtolower( $m[1] );
	}

	public function ready() {
		return null !== $this->base && '' !== $this->code;
	}

	/**
	 * @return array{verdict:string, raison:string, statut:string, http:int, sms_actif:bool, dernier_sms:string}
	 */
	public function verify( $reference, $amount, $currency, $cashier, $payer = '' ) {
		if ( ! $this->ready() ) {
			return array( 'verdict' => 'ATTENDRE', 'raison' => __( 'Kinyan is not configured (space link or API key).', 'kinyan-mobile-money' ), 'statut' => '', 'http' => 0 );
		}
		$headers = array( 'content-type' => 'application/json' );
		$body    = array(
			'reference' => (string) $reference,
			'montant'   => (string) $amount,
			'devise'    => (string) $currency,
			'caisse'    => (string) $cashier,
			'payeur'    => (string) $payer,
		);
		if ( 0 === strpos( $this->code, 'kny_' ) ) {
			$headers['authorization'] = 'Bearer ' . $this->code;
		} else {
			$body['code'] = $this->code;
		}
		$response = wp_remote_post( $this->base . '/verifier', array(
			'timeout'     => 15,
			'redirection' => 0,
			'headers'     => $headers,
			'body'        => wp_json_encode( $body ),
		) );
		if ( is_wp_error( $response ) ) {
			return array( 'verdict' => 'ATTENDRE', 'raison' => __( 'Kinyan cannot be reached right now: it will be checked again in a few minutes.', 'kinyan-mobile-money' ), 'statut' => '', 'http' => 0 );
		}
		$http = (int) wp_remote_retrieve_response_code( $response );
		$body = json_decode( (string) wp_remote_retrieve_body( $response ), true );
		if ( ! is_array( $body ) || empty( $body['verdict'] ) ) {
			/* translators: %d: HTTP status code */
			return array( 'verdict' => 'ATTENDRE', 'raison' => sprintf( __( 'Unreadable answer from Kinyan (HTTP %d).', 'kinyan-mobile-money' ), $http ), 'statut' => '', 'http' => $http );
		}
		$verdict = in_array( $body['verdict'], array( 'LIVRER', 'ATTENDRE', 'NE_PAS_LIVRER' ), true ) ? $body['verdict'] : 'ATTENDRE';
		// A "paid" answer is trusted only with HTTP 200. A wrong key (401) or a locked space (423) is not a payment refusal.
		if ( 200 !== $http ) {
			$verdict = 'ATTENDRE';
		}
		return array(
			'verdict' => $verdict,
			'raison'  => isset( $body['raison'] ) ? sanitize_text_field( $body['raison'] ) : '',
			'statut'  => isset( $body['statut'] ) ? sanitize_key( $body['statut'] ) : '',
			'http'    => $http,
			// Real-time SMS on: when the merchant's phone last forwarded an SMS ('' = never).
			'sms_actif'   => 200 === $http && array_key_exists( 'dernierSms', $body ),
			'dernier_sms' => isset( $body['dernierSms'] ) ? sanitize_text_field( $body['dernierSms'] ) : '',
		);
	}
}

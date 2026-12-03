<?php
/**
 * Appel à l'espace Kinyan d'une boutique. Le code boutique ne quitte jamais le serveur WordPress.
 * Règle : en cas de panne, de délai dépassé ou de réponse illisible, la réponse est « ATTENDRE », jamais « LIVRER ».
 */

defined( 'ABSPATH' ) || exit;

class Kinyan_Client {

	/** @var string */
	private $base;
	/** @var string */
	private $code;

	/**
	 * @param string $lien_espace Lien de l'espace, ex. https://verifie.leonelmaken.com/b/abcdefgh23
	 * @param string $code        Code boutique.
	 */
	public function __construct( $lien_espace, $code ) {
		$this->base = self::api_depuis_lien( $lien_espace );
		$this->code = (string) $code;
	}

	/** https://hote/b/<id> → https://hote/api/b/<id> ; null si le lien n'a pas la bonne forme. */
	public static function api_depuis_lien( $lien ) {
		$lien = trim( (string) $lien );
		if ( ! preg_match( '#^https://([a-z0-9.-]+)(?::\d+)?/b/([a-z2-9]{10})/?$#i', $lien, $m ) ) {
			// Tests locaux uniquement : http://localhost ou 127.0.0.1
			if ( ! preg_match( '#^http://(localhost|127\.0\.0\.1)(?::\d+)?/b/([a-z2-9]{10})/?$#i', $lien, $m ) ) {
				return null;
			}
		}
		$parts = wp_parse_url( $lien );
		$port  = isset( $parts['port'] ) ? ':' . $parts['port'] : '';
		return $parts['scheme'] . '://' . $parts['host'] . $port . '/api/b/' . strtolower( $m[2] );
	}

	public function pret() {
		return null !== $this->base && '' !== $this->code;
	}

	/**
	 * @return array{verdict:string, raison:string, statut?:string}
	 */
	public function verifier( $reference, $montant, $devise, $caisse ) {
		if ( ! $this->pret() ) {
			return array( 'verdict' => 'ATTENDRE', 'raison' => 'Kinyan n\'est pas configuré (lien de l\'espace ou code boutique).' );
		}
		$reponse = wp_remote_post( $this->base . '/verifier', array(
			'timeout'     => 15,
			'redirection' => 0,
			'headers'     => array( 'content-type' => 'application/json' ),
			'body'        => wp_json_encode( array(
				'reference' => (string) $reference,
				'montant'   => (string) $montant,
				'devise'    => (string) $devise,
				'code'      => $this->code,
				'caisse'    => (string) $caisse,
			) ),
		) );
		if ( is_wp_error( $reponse ) ) {
			return array( 'verdict' => 'ATTENDRE', 'raison' => 'Kinyan injoignable pour le moment : nouvelle vérification dans quelques minutes.' );
		}
		$http  = (int) wp_remote_retrieve_response_code( $reponse );
		$corps = json_decode( (string) wp_remote_retrieve_body( $reponse ), true );
		if ( ! is_array( $corps ) || empty( $corps['verdict'] ) ) {
			return array( 'verdict' => 'ATTENDRE', 'raison' => 'Réponse de Kinyan illisible (HTTP ' . $http . ').' );
		}
		$verdict = in_array( $corps['verdict'], array( 'LIVRER', 'ATTENDRE', 'NE_PAS_LIVRER' ), true ) ? $corps['verdict'] : 'ATTENDRE';
		// Un « LIVRER » n'est cru que s'il arrive avec un HTTP 200.
		if ( 'LIVRER' === $verdict && 200 !== $http ) {
			$verdict = 'ATTENDRE';
		}
		return array(
			'verdict' => $verdict,
			'raison'  => isset( $corps['raison'] ) ? (string) $corps['raison'] : '',
			'statut'  => isset( $corps['statut'] ) ? (string) $corps['statut'] : '',
			'http'    => $http,
		);
	}
}

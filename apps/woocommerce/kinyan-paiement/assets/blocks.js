/* Kinyan – Mobile Money vérifié : champ « ID de transaction » dans la caisse en blocs. Sans étape de construction. */
( function () {
	const { registerPaymentMethod } = window.wc.wcBlocksRegistry;
	const { getSetting } = window.wc.wcSettings;
	const { createElement: h, useEffect, useState } = window.wp.element;
	const { decodeEntities } = window.wp.htmlEntities;

	const data = getSetting( 'kinyan_data', {} );
	const titre = decodeEntities( data.title || 'Mobile Money' );

	const Contenu = ( props ) => {
		const { eventRegistration, emitResponse, billing } = props;
		const [ ref, setRef ] = useState( '' );
		const total = billing && billing.cartTotal ? billing.cartTotal.value / Math.pow( 10, billing.currency.minorUnit ) : null;

		useEffect( () => {
			return eventRegistration.onPaymentSetup( () => {
				const propre = ref.replace( /[^A-Za-z0-9.\-]/g, '' ).toUpperCase();
				if ( propre.length < 6 ) {
					return { type: emitResponse.responseTypes.ERROR, message: "Colle l'ID de transaction de ton SMS de paiement." };
				}
				return { type: emitResponse.responseTypes.SUCCESS, meta: { paymentMethodData: { kinyan_reference: propre } } };
			} );
		}, [ ref, eventRegistration.onPaymentSetup, emitResponse.responseTypes ] );

		return h( 'div', { className: 'kinyan-paiement' },
			data.description ? h( 'p', null, decodeEntities( data.description ) ) : null,
			total !== null ? h( 'p', null, h( 'strong', null, 'Montant exact à envoyer : ' + Math.round( total ).toLocaleString( 'fr-FR' ) + ' FCFA' ) ) : null,
			h( 'ul', null, ( data.lignes || [] ).map( ( l, i ) => h( 'li', { key: i }, decodeEntities( l ) ) ) ),
			data.nom ? h( 'p', null, 'Nom du titulaire : ' + decodeEntities( data.nom ) ) : null,
			h( 'label', { htmlFor: 'kinyan-reference', style: { display: 'block', fontWeight: 600, marginTop: '8px' } }, 'ID de transaction (dans ton SMS de confirmation)' ),
			h( 'input', {
				id: 'kinyan-reference', type: 'text', value: ref, maxLength: 40, autoComplete: 'off', placeholder: '20014285682',
				onChange: ( e ) => setRef( e.target.value ), style: { width: '100%', boxSizing: 'border-box', padding: '10px', fontSize: '16px' },
			} )
		);
	};

	registerPaymentMethod( {
		name: 'kinyan',
		label: h( 'span', null, titre ),
		ariaLabel: titre,
		content: h( Contenu ),
		edit: h( Contenu ),
		canMakePayment: () => true,
		supports: { features: data.supports || [ 'products' ] },
	} );
} )();

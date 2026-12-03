/* Kinyan Mobile Money: transaction ID field in the block-based checkout. No build step. */
( function () {
	const { registerPaymentMethod } = window.wc.wcBlocksRegistry;
	const { getSetting } = window.wc.wcSettings;
	const { createElement: h, useEffect, useState } = window.wp.element;
	const { decodeEntities } = window.wp.htmlEntities;
	const { __, sprintf } = window.wp.i18n;

	const data = getSetting( 'kinyan_data', {} );
	const title = decodeEntities( data.title || 'Mobile Money' );

	const Content = ( props ) => {
		const { eventRegistration, emitResponse, billing } = props;
		const [ ref, setRef ] = useState( '' );
		const [ payer, setPayer ] = useState( '' );
		const total = billing && billing.cartTotal ? billing.cartTotal.value / Math.pow( 10, billing.currency.minorUnit ) : null;

		useEffect( () => {
			return eventRegistration.onPaymentSetup( () => {
				const clean = ref.replace( /[^A-Za-z0-9.\-]/g, '' ).toUpperCase();
				if ( clean.length < 6 ) {
					return { type: emitResponse.responseTypes.ERROR, message: __( 'Paste the transaction ID from your payment SMS (at least 6 characters).', 'kinyan-mobile-money' ) };
				}
				const digits = payer.replace( /\D/g, '' );
				if ( digits.length !== 4 ) {
					return { type: emitResponse.responseTypes.ERROR, message: __( 'Enter the last 4 digits of the phone number you paid from.', 'kinyan-mobile-money' ) };
				}
				return { type: emitResponse.responseTypes.SUCCESS, meta: { paymentMethodData: { kinyan_reference: clean, kinyan_payer: digits } } };
			} );
		}, [ ref, payer, eventRegistration.onPaymentSetup, emitResponse.responseTypes ] );

		return h( 'div', { className: 'kinyan-mobile-money' },
			data.description ? h( 'p', null, decodeEntities( data.description ) ) : null,
			total !== null ? h( 'p', null, h( 'strong', null,
				/* translators: %s: amount in CFA francs */
				sprintf( __( 'Exact amount to send: %s FCFA', 'kinyan-mobile-money' ), Math.round( total ).toLocaleString() ) ) ) : null,
			h( 'ul', null, ( data.lines || [] ).map( ( l, i ) => h( 'li', { key: i }, decodeEntities( l ) ) ) ),
			data.holder ? h( 'p', null,
				/* translators: %s: account holder name */
				sprintf( __( 'Account holder: %s', 'kinyan-mobile-money' ), decodeEntities( data.holder ) ) ) : null,
			h( 'label', { htmlFor: 'kinyan-reference', style: { display: 'block', fontWeight: 600, marginTop: '8px' } },
				__( 'Transaction ID (in your confirmation SMS)', 'kinyan-mobile-money' ) ),
			h( 'input', {
				id: 'kinyan-reference', type: 'text', value: ref, maxLength: 40, autoComplete: 'off', placeholder: '20014285682',
				onChange: ( e ) => setRef( e.target.value ),
				style: { width: '100%', boxSizing: 'border-box', padding: '10px', fontSize: '16px' },
			} ),
			h( 'label', { htmlFor: 'kinyan-payer', style: { display: 'block', fontWeight: 600, marginTop: '12px' } },
				__( 'Last 4 digits of the number you paid from', 'kinyan-mobile-money' ) ),
			h( 'input', {
				id: 'kinyan-payer', type: 'text', value: payer, maxLength: 4, inputMode: 'numeric', autoComplete: 'off', placeholder: '1234',
				onChange: ( e ) => setPayer( e.target.value.replace( /\D/g, '' ) ),
				style: { width: '8em', boxSizing: 'border-box', padding: '10px', fontSize: '16px' },
			} )
		);
	};

	registerPaymentMethod( {
		name: 'kinyan',
		label: h( 'span', null, title ),
		ariaLabel: title,
		content: h( Content ),
		edit: h( Content ),
		canMakePayment: () => true,
		supports: { features: data.supports || [ 'products' ] },
	} );
} )();

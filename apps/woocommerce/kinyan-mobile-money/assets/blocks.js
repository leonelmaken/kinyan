/* Kinyan Mobile Money: transaction ID field in the block-based checkout. No build step. */
( function () {
	const { registerPaymentMethod } = window.wc.wcBlocksRegistry;
	const { getSetting } = window.wc.wcSettings;
	const { createElement: h, useEffect, useState } = window.wp.element;
	const { decodeEntities } = window.wp.htmlEntities;
	const { __, sprintf } = window.wp.i18n;

	const data = getSetting( 'kinyan_data', {} );

	// The customer may paste the whole SMS. Same rule as idDepuisTexte() in Kinyan and id_from_text() in PHP.
	const idFromText = ( text ) => {
		const t = String( text || '' ).replace( /\s+/g, ' ' ).trim();
		if ( ! t ) return '';
		const m = /(?:financial\s+transaction\s+id|transaction\s*id|id\s*(?:de\s*)?(?:la\s*)?transaction|txn\s*id|trans\.?\s*id|r[ée]f(?:[ée]rence)?)\s*[:#.]?\s*([A-Z0-9][A-Z0-9.\-]{5,29})/i.exec( t );
		if ( m ) return m[ 1 ].replace( /[.\-]+$/, '' );
		if ( t.length <= 40 && ! /\s/.test( t ) ) return t;
		const nums = ( t.match( /\d{9,15}/g ) || [] ).filter( ( n ) => ! /^(?:237)?6\d{8}$/.test( n ) );
		return nums[ 0 ] || '';
	};

	const copy = ( text, done ) => {
		if ( navigator.clipboard ) navigator.clipboard.writeText( text ).then( done, () => {} );
	};
	const btn = { display: 'inline-block', marginLeft: '8px', padding: '4px 10px', border: '1px solid currentColor', borderRadius: '6px', fontSize: '14px', textDecoration: 'none', background: 'transparent', cursor: 'pointer', color: 'inherit' };
	const title = decodeEntities( data.title || 'Mobile Money' );

	const Content = ( props ) => {
		const { eventRegistration, emitResponse, billing } = props;
		const [ ref, setRef ] = useState( '' );
		const [ payer, setPayer ] = useState( '' );
		const [ copied, setCopied ] = useState( '' );
		const found = idFromText( ref );
		const total = billing && billing.cartTotal ? billing.cartTotal.value / Math.pow( 10, billing.currency.minorUnit ) : null;

		useEffect( () => {
			return eventRegistration.onPaymentSetup( () => {
				const clean = idFromText( ref ).replace( /[^A-Za-z0-9.\-]/g, '' ).toUpperCase();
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
			total !== null ? h( 'button', { type: 'button', style: { ...btn, marginLeft: 0, marginBottom: '8px' }, onClick: () => copy( String( Math.round( total ) ), () => setCopied( 'amount' ) ) },
				copied === 'amount' ? __( 'Amount copied', 'kinyan-mobile-money' ) : __( 'Copy amount', 'kinyan-mobile-money' ) ) : null,
			h( 'ul', null, ( data.operators || [] ).map( ( o, i ) => h( 'li', { key: i, style: { marginBottom: '8px' } },
				/* translators: 1: operator name, 2: phone number */
				sprintf( __( '%1$s: send to %2$s', 'kinyan-mobile-money' ), decodeEntities( o.name ), decodeEntities( o.number ) ),
				h( 'button', { type: 'button', style: btn, onClick: () => copy( o.number.replace( /\s/g, '' ), () => setCopied( 'n' + i ) ) },
					copied === 'n' + i ? __( 'Copied', 'kinyan-mobile-money' ) : __( 'Copy number', 'kinyan-mobile-money' ) ),
				o.tel ? h( 'a', { href: o.tel, style: btn },
					/* translators: %s: USSD code such as *126# */
					sprintf( __( 'Dial %s', 'kinyan-mobile-money' ), o.ussd ) ) : null
			) ) ),
			data.holder ? h( 'p', null,
				/* translators: %s: account holder name */
				sprintf( __( 'Account holder: %s', 'kinyan-mobile-money' ), decodeEntities( data.holder ) ) ) : null,
			h( 'label', { htmlFor: 'kinyan-reference', style: { display: 'block', fontWeight: 600, marginTop: '8px' } },
				__( 'Transaction ID, or paste your whole confirmation SMS', 'kinyan-mobile-money' ) ),
			h( 'textarea', {
				id: 'kinyan-reference', value: ref, maxLength: 600, rows: 2, autoComplete: 'off', placeholder: '20014285682',
				onChange: ( e ) => setRef( e.target.value ),
				style: { width: '100%', boxSizing: 'border-box', padding: '10px', fontSize: '16px', fontFamily: 'inherit' },
			} ),
			ref && found && found !== ref.trim() ? h( 'p', { style: { margin: '4px 0 0', fontSize: '14px' } },
				/* translators: %s: transaction ID found in the pasted SMS */
				sprintf( __( 'ID found: %s', 'kinyan-mobile-money' ), found ) ) : null,
			ref && ! found ? h( 'p', { style: { margin: '4px 0 0', fontSize: '14px' } },
				__( 'No transaction ID found. Paste the SMS you received after paying.', 'kinyan-mobile-money' ) ) : null,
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

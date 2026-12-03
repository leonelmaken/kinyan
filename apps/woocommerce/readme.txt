=== Kinyan Mobile Money ===
Contributors: leonelmaken
Tags: mobile money, mtn momo, orange money, cameroon, payment
Requires at least: 6.5
Tested up to: 7.1
Requires PHP: 7.4
Stable tag: 0.2.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Verified MTN MoMo and Orange Money payments for WooCommerce. Orders are confirmed only when the money is really on your account.

== Description ==

In Cameroon and across the CFA franc zone, many online shops take Mobile Money payments by hand: the customer sends money, then shows a screenshot or an SMS. Screenshots and SMS can be faked, and checking every payment by hand is slow.

Kinyan Mobile Money adds a payment method to your checkout:

1. The customer sees the exact amount and your MTN MoMo or Orange Money number.
2. They pay from their phone, then paste the transaction ID from their confirmation SMS.
3. Kinyan checks on your own account that the money arrived, for the right amount, and that this ID was never used before.

* **Paid**: the order moves to Processing automatically.
* **Not arrived yet**: the order waits On hold and is re-checked automatically (every 5 minutes for the first hour, then every hour). Unpaid orders are cancelled after the delay you choose, and their stock is restored.
* **Refused** (wrong amount, ID already used, money sent out instead of received): the order is not confirmed and the customer sees why.

Kinyan never receives, holds or moves money. It reads your own account (your Mobile Money statement, or the payment SMS your phone receives) to tell whether a payment arrived. If Kinyan cannot be reached, orders are never confirmed by mistake: they wait.

Works with the classic checkout and the block-based checkout. Compatible with High-Performance Order Storage.

== External services ==

This plugin relies on the Kinyan service, operated by Leonel Maken at https://verifie.leonelmaken.com, to check payments. It is required for the plugin to work.

* **What is sent, and when**: when a customer places an order with this payment method, and when an order waiting for payment is re-checked, your server sends the transaction ID entered by the customer, the order amount, the currency, the order number and your store code to `https://verifie.leonelmaken.com/api/b/<your-space>/verifier`. When you save the settings, a test request with a dummy ID is sent to check your store code.
* **What is not sent**: the customer's name, email address, phone number or address.
* Terms of use: https://verifie.leonelmaken.com/conditions
* Privacy policy: https://verifie.leonelmaken.com/confidentialite

== Installation ==

1. Create your free Kinyan space at https://verifie.leonelmaken.com. You get a link, a manager code and a store (cashier) code.
2. In your space, import your Mobile Money statement, or turn on real-time SMS forwarding so payments are confirmed within seconds.
3. Install and activate this plugin, then go to WooCommerce > Settings > Payments > Mobile Money verified by Kinyan.
4. Enter your MTN MoMo and/or Orange Money number, the account holder name, your space link and your store code. Saving tests the connection.
5. Your store currency must be the CFA franc (XAF or XOF).

== Frequently Asked Questions ==

= Can my customers see my store code? =

No. It stays on your WordPress server. Only your server talks to Kinyan.

= What happens if Kinyan does not answer? =

The order stays On hold and is never confirmed without a confirmation. It is re-checked automatically, and also each time the customer opens their order page.

= Can a customer reuse an old transaction ID? =

No. An ID can confirm only one order, both in your store and in your Kinyan space.

= Does it handle refunds? =

Not yet. Refund the customer from your Mobile Money account, then mark the order as refunded in WooCommerce.

== Changelog ==

= 0.2.0 =
* English source strings with a French translation.
* Connection test when saving the settings.
* Unpaid orders cancelled after a chosen delay, stock restored.
* Re-check when the customer opens their order page (does not rely only on WP-Cron).
* Brake on repeated wrong transaction IDs.
* A wrong store code or a locked space puts the order on hold instead of refusing the customer.
* Suggested privacy policy text.

= 0.1.0 =
* First version.

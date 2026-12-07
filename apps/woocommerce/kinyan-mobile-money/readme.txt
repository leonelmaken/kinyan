=== Kinyan Mobile Money ===
Contributors: leonelmaken
Tags: mobile money, mtn momo, orange money, cameroon, payment
Requires at least: 6.5
Tested up to: 7.1
Requires PHP: 7.4
Stable tag: 0.6.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Verified MTN MoMo and Orange Money payments for WooCommerce. Orders are confirmed only when the money is really on your account.

== Description ==

In Cameroon and across the CFA franc zone, many online shops take Mobile Money payments by hand: the customer sends money, then shows a screenshot or an SMS. Screenshots and SMS can be faked, and checking every payment by hand is slow.

Kinyan Mobile Money adds a payment method to your checkout:

1. The customer sees the exact amount and your MTN MoMo and/or Orange Money number, with buttons to copy the amount and the number and to open their phone dialer on the right code (*126#, #150#, or the code you set for your country).
2. They pay from their phone, then paste the transaction ID, or their whole confirmation SMS (the ID is found in it), and type the last 4 digits of the number they paid from.
3. Kinyan checks on your own account that the money arrived, for the right amount, and that this ID was never used before. When real-time SMS forwarding is on, it also checks that the payment came from the number whose last 4 digits the customer typed. With statements only, the ID and amount checks apply.

* **Paid**: the order moves to Processing automatically.
* **Not arrived yet**: the order waits On hold and is re-checked automatically (every 5 minutes for the first hour, then every hour). Unpaid orders are cancelled after the delay you choose (2 hours by default), and their stock is restored.
* **Refused** (wrong amount, ID already used, money sent out instead of received): the order is not confirmed. The customer sees one neutral message, so a fraudster learns nothing about other people's payments; the exact reason is written in the order note for you.

Kinyan never receives, holds or moves money. It reads your own account (your Mobile Money statement, or the payment SMS your phone receives) to tell whether a payment arrived. If Kinyan cannot be reached, orders are never confirmed by mistake: they wait.

Works with the classic checkout and the block-based checkout. Compatible with High-Performance Order Storage.

Kinyan is an independent open source project. It is not affiliated with, endorsed by or sponsored by MTN, Orange or any mobile network operator or bank. MTN MoMo and Orange Money are trademarks of their respective owners.

== External services ==

This plugin relies on the Kinyan service, operated by Leonel Maken at https://verifie.leonelmaken.com, to check payments. It is required for the plugin to work.

* **What is sent, and when**: when a customer places an order with this payment method, and when an order waiting for payment is re-checked, your server sends the transaction ID entered by the customer, the last 4 digits of the payer's number, the order amount, the currency, the order number and your API key to `https://verifie.leonelmaken.com/api/b/<your-space>/verifier`. When you save the settings, a test request with a dummy ID is sent to check your API key.
* **What is not sent**: the customer's name, email address, full phone number or address.
* Terms of use: https://verifie.leonelmaken.com/conditions
* Privacy policy: https://verifie.leonelmaken.com/confidentialite

== Installation ==

1. Create your free Kinyan space at https://verifie.leonelmaken.com. You get a link, a manager code and a store (cashier) code. In the space, create an API key under "Key for your site".
2. In your space, import your Mobile Money statement, or turn on real-time SMS forwarding so payments are confirmed within seconds.
3. Install and activate this plugin, then go to WooCommerce > Settings > Payments > Mobile Money verified by Kinyan.
4. Enter your MTN MoMo and/or Orange Money number, the account holder name, your space link and your API key. Saving tests the connection.
5. Your store currency must be the CFA franc (XAF or XOF).

== Frequently Asked Questions ==

= Can my customers see my API key? =

No. It stays on your WordPress server. Only your server talks to Kinyan. The key can only verify payments: if your site is hacked, revoke it in your Kinyan space and create a new one.

= Why the last 4 digits of the payer's number? =

Mobile Money transaction IDs follow each other. Without a second check, someone could try the IDs next to their own and claim another customer's payment. Kinyan compares the 4 digits with the payment SMS your phone received. A wrong guess is refused, and the real payer can still use their ID. This check works when real-time SMS is on; with statements only, the ID and amount checks still apply.

= What happens if Kinyan does not answer? =

The order stays On hold and is never confirmed without a confirmation. It is re-checked automatically, and also each time the customer opens their order page.

= What happens during an operator or network outage? =

When many orders start waiting at the same time, Kinyan treats it as an outage: you get one email and a dashboard warning instead of one alert per order, and waiting orders are not cancelled at your deadline. Kinyan keeps checking them every hour for up to 24 more hours, so a payment that arrives once the network is back still confirms the order.

= Can a customer reuse an old transaction ID? =

No. An ID can confirm only one order, both in your store and in your Kinyan space.

= My site has few visitors. Will re-checks still run? =

Re-checks use Action Scheduler, which ships with WooCommerce (see Tools > Scheduled Actions). Like WP-Cron, it is triggered by visits to your site. On a quiet site, add a real cron job at your host that calls `https://your-site/wp-cron.php` every 5 minutes, and set `define( 'DISABLE_WP_CRON', true );` in wp-config.php. An order is also re-checked each time the customer opens their order page.

= What if my phone is off? =

With real-time SMS, payments are confirmed through the phone that receives your Mobile Money SMS. If orders wait and that phone has forwarded nothing for over an hour, you get an email (at most every 6 hours) and a warning in your dashboard.

= Does it handle refunds? =

Not yet. Refund the customer from your Mobile Money account, then mark the order as refunded in WooCommerce.

== Screenshots ==

1. The payment method at checkout: amount and number to copy, buttons to open the dialer, the transaction ID (or the whole SMS) and the payer's last 4 digits.

== Changelog ==

= 0.6.0 =
* A payment still unconfirmed after 15 minutes is flagged in the order note, and the store admin gets an email (at most one every 15 minutes).
* Outage detection: when 5 orders start waiting within 10 minutes, one grouped email and a dashboard warning replace per-order alerts.
* During an outage, waiting orders are no longer cancelled at the deadline: cancellation is postponed by up to 24 hours, so a payment that arrives once the network is back is not lost.

= 0.5.1 =
* Sites behind a trusted reverse proxy can pass the real visitor address with the `kinyan_mm_client_ip` filter.
* The guessing limit now relies on the connection address seen by the server only.
* Translations are now delivered by WordPress.org.
* Clearer description of which checks need real-time SMS.

= 0.5.0 =
* Buttons to copy the amount and the number, and to open the dialer on the MTN MoMo or Orange Money code.
* Dial codes can be changed, for Orange Money or MTN outside Cameroon.
* The customer can paste the whole confirmation SMS: the transaction ID is taken out of it (MTN, Orange Money, bank references).

= 0.4.0 =
* Re-checks run with Action Scheduler (WooCommerce) instead of plain WP-Cron.
* Email and dashboard warning when your phone stops forwarding payment SMS while orders wait.
* Unpaid orders are cancelled after 2 hours by default (was 24), so stock is not held for long.

= 0.3.0 =
* The customer also gives the last 4 digits of the number they paid from: a guessed or stolen ID is refused.
* One neutral message for every refusal: the customer no longer learns the amount or the existence of an ID. The exact reason goes into the order note.
* API key (kny_…) instead of the store code: it can only verify payments and can be revoked from your Kinyan space. The store code still works.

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

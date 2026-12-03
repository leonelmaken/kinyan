<?php
// Suppression de l'extension : on efface ses réglages (lien de l'espace, code boutique).
defined( 'WP_UNINSTALL_PLUGIN' ) || exit;
delete_option( 'woocommerce_kinyan_settings' );
wp_clear_scheduled_hook( 'kinyan_reverifier' );

<?php
/**
 * Plugin Name:       AI Visits Tracker
 * Description:       Counts the visits of AI crawlers and assistants (ChatGPT, Claude, Perplexity, Gemini and more), and the people that AI assistants send to this site.
 * Version:           1.0.0
 * Requires at least: 5.6
 * Requires PHP:      7.2
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Update URI:        false
 * Text Domain:       ai-visits-tracker
 *
 * @package AI_Visits_Tracker
 */

defined( 'ABSPATH' ) || exit;

define( 'AIVT_VERSION', '1.0.0' );

/*
 * How it works
 *
 * - AI bots: at the very end of each request (shutdown, PHP_INT_MAX) the user agent is
 *   compared with a list of plain AI bot tokens. On a match, the visitor's response is
 *   finished first (PHP-FPM or LiteSpeed), then one hit is posted to <endpoint>/collect:
 *   user agent, path without the query string, status code, IP addresses, host.
 *   People's visits are never sent. Cookies and Authorization headers are never sent.
 *   The "Report AI bot visits from WordPress" setting turns this off, for a site where a
 *   Cloudflare Worker or another server tracker already reports the bots.
 * - AI referrals: the optional visitor tag (wp_footer) sends one beacon when a visitor
 *   came from an AI assistant. It uses no cookies and no storage.
 * - Once a day: the token list is refreshed from <endpoint>/patterns and a heartbeat
 *   with the plugin, WordPress and PHP versions and the page cache found is sent.
 *
 * Settings, in this order: the AIVT_ENDPOINT and AIVT_KEY constants (wp-config.php),
 * the Settings > AI Visits page, then aivt-config.php next to this file (the
 * pre-configured download).
 *
 * The endpoint must use https and is only reached with wp_safe_remote_post() and
 * wp_safe_remote_get(), so it cannot point to a local or private address. Sites whose
 * environment type (WP_ENVIRONMENT_TYPE) is local or development may use http and a
 * local server, for testing.
 */

/**
 * The AI bot user agent tokens this version knows: plain lower-case text, matched with stripos().
 *
 * Generated from the AI Visits bot catalog. The server list (refreshed daily) is added to it.
 *
 * @return string[]
 */
function aivt_builtin_tokens() {
	return array(
		// aivt-tokens:start
		'cloudflarebrowserrenderingcrawler',
		'cohere-training-data-crawler',
		'google-cloudvertexbot',
		'google-gemininotebook',
		'gemini-deep-research',
		'meta-externalfetcher',
		'meta-externalagent',
		'mistralai-training',
		'google-notebooklm',
		'claude-searchbot',
		'yandexadditional',
		'meta-webindexer',
		'mistralai-index',
		'perplexity-user',
		'amazonbuyforme',
		'amzn-searchbot',
		'firecrawlagent',
		'kimi-searchbot',
		'mistralai-user',
		'chatgpt agent',
		'duckassistbot',
		'oai-searchbot',
		'perplexitybot',
		'xai-searchbot',
		'anthropic-ai',
		'chatgpt-user',
		'claude-agent',
		'diffbot-user',
		'exasearchbot',
		'google-agent',
		'imagesiftbot',
		'kagi-fetcher',
		'claude-user',
		'deepseekbot',
		'facebookbot',
		'googleother',
		'img2dataset',
		'bytespider',
		'claude-web',
		'manus-user',
		'amazonbot',
		'amzn-user',
		'claudebot',
		'cohere-ai',
		'doubaobot',
		'kimi-user',
		'linkupbot',
		'shap-user',
		'tavilybot',
		'applebot',
		'pangubot',
		'petalbot',
		'phindbot',
		'timpibot',
		'andibot',
		'diffbot',
		'exauser',
		'grokbot',
		'kagibot',
		'kimibot',
		'novaact',
		'qwenbot',
		'shapbot',
		'ai2bot',
		'gptbot',
		'omgili',
		'youbot',
		'ccbot',
		'aivisitscheck',
		// aivt-tokens:end
	);
}

/**
 * Keeps plain lower-case tokens only. Server tokens are text, never patterns.
 *
 * @param mixed $list Tokens.
 * @return string[]
 */
function aivt_clean_tokens( $list ) {
	$tokens = array();

	foreach ( (array) $list as $token ) {
		if ( ! is_string( $token ) ) {
			continue;
		}

		$token = strtolower( trim( $token ) );

		if ( 1 === preg_match( '/^[a-z0-9 ._-]{3,64}$/', $token ) ) {
			$tokens[ $token ] = true;
		}

		if ( count( $tokens ) >= 500 ) {
			break;
		}
	}

	return array_keys( $tokens );
}

/**
 * The tokens in use: the built-in list plus the list last fetched from the server.
 *
 * @return string[]
 */
function aivt_tokens() {
	static $tokens = null;

	if ( null === $tokens ) {
		$tokens   = aivt_builtin_tokens();
		$patterns = get_option( 'aivt_patterns' );

		if ( is_array( $patterns ) && ! empty( $patterns['tokens'] ) ) {
			$tokens = array_values( array_unique( array_merge( $tokens, aivt_clean_tokens( $patterns['tokens'] ) ) ) );
		}
	}

	return $tokens;
}

/**
 * Whether a user agent belongs to an AI bot.
 *
 * @param string $ua User agent.
 * @return bool
 */
function aivt_match_bot( $ua ) {
	foreach ( aivt_tokens() as $token ) {
		if ( false !== stripos( $ua, $token ) ) {
			return true;
		}
	}

	return false;
}

/**
 * The settings saved on the Settings > AI Visits page.
 *
 * 'bots' is "Report AI bot visits from WordPress" (on unless it was turned off).
 *
 * @return array{endpoint: string, key: string, public_key: string, tag_enabled: bool, bots: bool}
 */
function aivt_settings() {
	$saved    = get_option( 'aivt_settings' );
	$settings = wp_parse_args(
		is_array( $saved ) ? $saved : array(),
		array(
			'endpoint'    => '',
			'key'         => '',
			'public_key'  => '',
			'tag_enabled' => true,
			'bots'        => true,
		)
	);

	$settings['endpoint']    = (string) $settings['endpoint'];
	$settings['key']         = (string) $settings['key'];
	$settings['public_key']  = (string) $settings['public_key'];
	$settings['tag_enabled'] = (bool) $settings['tag_enabled'];
	$settings['bots']        = (bool) $settings['bots'];

	return $settings;
}

/**
 * Whether this is a local or development site (WP_ENVIRONMENT_TYPE). Only there may the
 * endpoint use http or a local server, for testing. Changing it needs access to the files.
 *
 * @return bool
 */
function aivt_is_dev_site() {
	return function_exists( 'wp_get_environment_type' ) && in_array( wp_get_environment_type(), array( 'local', 'development' ), true );
}

/**
 * The settings file that comes with a pre-configured download (aivt-config.php next to this file).
 *
 * @return array
 */
function aivt_bundled_config() {
	static $config = null;

	if ( null === $config ) {
		$config = array();
		$file   = __DIR__ . '/aivt-config.php';

		if ( is_readable( $file ) ) {
			$data = include $file;

			if ( is_array( $data ) ) {
				$config = $data;
			}
		}
	}

	return $config;
}

/**
 * Normalizes the endpoint: an https URL without a trailing slash or /collect. The server
 * key travels with every call, so http is refused (except on a local or development site).
 *
 * @param string $url Endpoint.
 * @return string Empty when invalid.
 */
function aivt_clean_endpoint( $url ) {
	$url = trim( (string) $url );
	$url = (string) preg_replace( '#/collect/?$#', '', untrailingslashit( $url ) );
	$url = esc_url_raw( $url, aivt_is_dev_site() ? array( 'https', 'http' ) : array( 'https' ) );

	return 1 === preg_match( '#^https?://[^/?\#]+#i', $url ) ? untrailingslashit( $url ) : '';
}

/**
 * Validates a server key (aiv_sk_...).
 *
 * @param string $key Key.
 * @return string Empty when invalid.
 */
function aivt_clean_key( $key ) {
	$key = trim( (string) $key );

	return 1 === preg_match( '/^aiv_sk_[A-Za-z0-9]{16,128}$/', $key ) ? $key : '';
}

/**
 * Validates a public key (aiv_pk_...), used by the visitor tag.
 *
 * @param string $key Key.
 * @return string Empty when invalid.
 */
function aivt_clean_public_key( $key ) {
	$key = trim( (string) $key );

	return 1 === preg_match( '/^aiv_pk_[A-Za-z0-9]{8,128}$/', $key ) ? $key : '';
}

/**
 * The connection to use: wp-config.php constants, then this site's settings, then aivt-config.php.
 *
 * @return array{endpoint: string, key: string, from: string}|null Null when not configured.
 */
function aivt_connection() {
	$endpoint = '';
	$key      = '';
	$from     = '';

	if ( defined( 'AIVT_ENDPOINT' ) && defined( 'AIVT_KEY' ) ) {
		$endpoint = (string) constant( 'AIVT_ENDPOINT' );
		$key      = (string) constant( 'AIVT_KEY' );
		$from     = 'constant';
	} else {
		$settings = aivt_settings();
		$bundled  = aivt_bundled_config();

		if ( '' !== $settings['endpoint'] && '' !== $settings['key'] ) {
			$endpoint = $settings['endpoint'];
			$key      = $settings['key'];
			$from     = 'option';
		} elseif ( ! empty( $bundled['endpoint'] ) && ! empty( $bundled['key'] ) ) {
			$endpoint = (string) $bundled['endpoint'];
			$key      = (string) $bundled['key'];
			$from     = 'file';
		}
	}

	$endpoint = aivt_clean_endpoint( $endpoint );
	$key      = aivt_clean_key( $key );

	if ( '' === $endpoint || '' === $key ) {
		return null;
	}

	return array(
		'endpoint' => $endpoint,
		'key'      => $key,
		'from'     => $from,
	);
}

/**
 * The visitor tag to print, when it is turned on and its URL and public key are known.
 *
 * @return array{src: string, key: string}|null
 */
function aivt_tag() {
	$settings = aivt_settings();

	if ( ! $settings['tag_enabled'] ) {
		return null;
	}

	$bundled = aivt_bundled_config();
	$conn    = aivt_connection();
	$public  = '';
	$src     = '';

	if ( defined( 'AIVT_PUBLIC_KEY' ) ) {
		$public = (string) constant( 'AIVT_PUBLIC_KEY' );
	} elseif ( '' !== $settings['public_key'] ) {
		$public = $settings['public_key'];
	} elseif ( ! empty( $bundled['public_key'] ) ) {
		$public = (string) $bundled['public_key'];
	}

	if ( ( ! $conn || 'file' === $conn['from'] ) && ! empty( $bundled['tag'] ) ) {
		$src = (string) $bundled['tag'];
	} elseif ( $conn ) {
		$src = $conn['endpoint'] . '/t.js';
	}

	$public = aivt_clean_public_key( $public );
	$src    = esc_url_raw( $src, array( 'https', 'http' ) );

	if ( '' === $public || '' === $src ) {
		return null;
	}

	return array(
		'src' => $src,
		'key' => $public,
	);
}

/**
 * Prints the visitor tag in the footer. It counts the people that AI assistants send to the site.
 *
 * @return void
 */
function aivt_print_tag() {
	if ( is_feed() || is_embed() ) {
		return;
	}

	$tag = aivt_tag();

	if ( ! $tag ) {
		return;
	}

	// phpcs:ignore WordPress.WP.EnqueuedResources.NonEnqueuedScript -- One async third-party tag with a data attribute, no dependencies.
	printf( '<script async src="%1$s" data-key="%2$s"></script>' . "\n", esc_url( $tag['src'] ), esc_attr( $tag['key'] ) );
}
add_action( 'wp_footer', 'aivt_print_tag', 99 );

/**
 * The plugin's state: key refused, last server reply, daily run, last test.
 *
 * @return array
 */
function aivt_state() {
	$state = get_option( 'aivt_state' );

	return wp_parse_args(
		is_array( $state ) ? $state : array(),
		array(
			'refused'  => '',
			'ok_at'    => 0,
			'daily_at' => 0,
			'site'     => '',
			'test'     => array(),
		)
	);
}

/**
 * Saves changes to the plugin's state.
 *
 * @param array $changes Keys to change.
 * @return void
 */
function aivt_update_state( $changes ) {
	update_option( 'aivt_state', array_merge( aivt_state(), $changes ) );
}

/**
 * A short fingerprint of a key, so a refused key is remembered without storing it twice.
 *
 * @param string $key Key.
 * @return string
 */
function aivt_fingerprint( $key ) {
	return substr( hash( 'sha256', (string) $key ), 0, 16 );
}

/**
 * Whether the server refused this key before (401 or 403). A new key, a test or the daily heartbeat clears it.
 *
 * @param array $conn Connection.
 * @return bool
 */
function aivt_key_refused( $conn ) {
	$state = aivt_state();

	return '' !== $state['refused'] && aivt_fingerprint( $conn['key'] ) === $state['refused'];
}

/**
 * Whether sending is paused (the server was busy or slow).
 *
 * @return bool
 */
function aivt_is_paused() {
	return false !== get_transient( 'aivt_pause' );
}

/**
 * Pauses sending.
 *
 * @param int $seconds How long, from 5 minutes to 1 hour.
 * @return void
 */
function aivt_pause( $seconds = 300 ) {
	$seconds = max( 5 * MINUTE_IN_SECONDS, min( HOUR_IN_SECONDS, (int) $seconds ) );
	set_transient( 'aivt_pause', time() + $seconds, $seconds );
}

/**
 * Reads a request header or server value as plain text: unslashed, no control characters, cut to $max bytes.
 *
 * @param string $name Key in $_SERVER.
 * @param int    $max  Maximum length.
 * @return string
 */
function aivt_server( $name, $max ) {
	if ( ! isset( $_SERVER[ $name ] ) || ! is_string( $_SERVER[ $name ] ) ) {
		return '';
	}

	// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- Sent as JSON data only, never printed or stored here.
	$value = (string) wp_unslash( $_SERVER[ $name ] );

	return substr( (string) preg_replace( '/[\x00-\x1F\x7F]/', '', $value ), 0, $max );
}

/**
 * An IP address, or an empty string.
 *
 * @param string $value Candidate.
 * @return string
 */
function aivt_ip( $value ) {
	$value = trim( (string) $value );

	return false !== filter_var( $value, FILTER_VALIDATE_IP ) ? $value : '';
}

/**
 * The whole X-Forwarded-For chain, 300 characters at most. Each proxy adds the address it
 * saw at the end, and the server picks the visitor's address from the right, so a longer
 * chain keeps its end (cut at an entry). The start is what the visitor sent.
 *
 * @return string
 */
function aivt_xff() {
	$xff = aivt_server( 'HTTP_X_FORWARDED_FOR', 65536 );

	if ( strlen( $xff ) > 300 ) {
		$xff = (string) preg_replace( '/^[^,]*,?/', '', substr( $xff, -300 ) );
	}

	return trim( $xff );
}

/**
 * The host name of this request, lower case and without the port.
 *
 * @return string
 */
function aivt_host() {
	$host = strtolower( (string) preg_replace( '/:\d+$/', '', aivt_server( 'HTTP_HOST', 255 ) ) );

	if ( 1 !== preg_match( '/^[a-z0-9.-]+$/', $host ) ) {
		$host = (string) wp_parse_url( home_url(), PHP_URL_HOST );
	}

	return $host;
}

/**
 * Whether WordPress runs from the command line.
 *
 * @return bool
 */
function aivt_is_cli() {
	return ( defined( 'WP_CLI' ) && WP_CLI ) || 'cli' === PHP_SAPI;
}

/**
 * Whether this request is a page view that may be counted: not the admin, AJAX, cron, the command line, XML-RPC or the login page.
 *
 * @return bool
 */
function aivt_is_tracked_request() {
	if ( is_admin() || wp_doing_ajax() || wp_doing_cron() || aivt_is_cli() ) {
		return false;
	}

	if ( defined( 'XMLRPC_REQUEST' ) && XMLRPC_REQUEST ) {
		return false;
	}

	return ! ( isset( $GLOBALS['pagenow'] ) && 'wp-login.php' === $GLOBALS['pagenow'] );
}

/**
 * The hit for this request when an AI bot made it, else null.
 *
 * @return array|null
 */
function aivt_current_hit() {
	$ua  = aivt_server( 'HTTP_USER_AGENT', 512 );
	$sig = aivt_server( 'HTTP_SIGNATURE_AGENT', 200 );

	if ( '' === $sig && ( '' === $ua || ! aivt_match_bot( $ua ) ) ) {
		return null;
	}

	$status = http_response_code();
	$uri    = aivt_server( 'REQUEST_URI', 4096 );
	$parts  = explode( '?', $uri, 2 );
	$method = strtoupper( aivt_server( 'REQUEST_METHOD', 16 ) );
	// The query string can hold emails or tokens, so it is dropped. The install check's own
	// request keeps it: its query (?aiv_check=...) only holds the check id.
	$path = false !== stripos( $ua, 'aivisitscheck' ) ? $uri : $parts[0];

	return array(
		'ua'     => $ua,
		'path'   => '' === $path ? '/' : substr( $path, 0, 2048 ),
		'status' => is_int( $status ) ? $status : 0,
		'ip'     => aivt_ip( aivt_server( 'REMOTE_ADDR', 64 ) ),
		'cfip'   => aivt_ip( aivt_server( 'HTTP_CF_CONNECTING_IP', 64 ) ),
		'xff'    => aivt_xff(),
		'ts'     => floor( microtime( true ) * 1000 ),
		'host'   => aivt_host(),
		'sig'    => $sig,
		'method' => '' === $method ? 'GET' : $method,
	);
}

/**
 * Ends the visitor's response so the report never slows the page (PHP-FPM or LiteSpeed).
 *
 * @return bool True when the visitor is no longer waiting.
 */
function aivt_finish_request() {
	if ( function_exists( 'session_status' ) && PHP_SESSION_ACTIVE === session_status() ) {
		session_write_close();
	}

	if ( function_exists( 'fastcgi_finish_request' ) ) {
		return (bool) fastcgi_finish_request();
	}

	if ( function_exists( 'litespeed_finish_request' ) ) {
		return (bool) litespeed_finish_request();
	}

	return false;
}

/**
 * Calls the endpoint. wp_safe_remote_post() and wp_safe_remote_get() refuse local and
 * private addresses, so the endpoint setting cannot be used to reach the site's own
 * network. A local or development site may call a local server, for testing.
 *
 * @param string $method GET or POST.
 * @param string $url    URL.
 * @param array  $args   Request arguments.
 * @return array|WP_Error
 */
function aivt_remote( $method, $url, $args ) {
	if ( aivt_is_dev_site() ) {
		return 'GET' === $method ? wp_remote_get( $url, $args ) : wp_remote_post( $url, $args );
	}

	return 'GET' === $method ? wp_safe_remote_get( $url, $args ) : wp_safe_remote_post( $url, $args );
}

/**
 * Posts a payload to <endpoint>/collect.
 *
 * @param array $conn     Connection.
 * @param array $payload  Body.
 * @param bool  $blocking Whether to wait for the answer.
 * @param int   $timeout  Seconds.
 * @return array|WP_Error
 */
function aivt_post( $conn, $payload, $blocking, $timeout ) {
	$body = wp_json_encode( $payload );

	if ( false === $body ) {
		return new WP_Error( 'aivt_json', __( 'The data could not be encoded.', 'ai-visits-tracker' ) );
	}

	return aivt_remote(
		'POST',
		$conn['endpoint'] . '/collect',
		array(
			'blocking'    => (bool) $blocking,
			'timeout'     => $timeout,
			'redirection' => 0,
			'headers'     => array(
				'Content-Type'  => 'application/json',
				'Authorization' => 'Bearer ' . $conn['key'],
			),
			'body'        => $body,
		)
	);
}

/**
 * Sends one AI bot hit and reacts to the answer.
 *
 * When the visitor's response is finished the call waits up to 3 seconds and reads the
 * answer. Otherwise it is non-blocking (about 1 second at most with cURL), and slow
 * calls pause sending for 5 minutes.
 *
 * @param array $conn     Connection.
 * @param array $hit      The hit.
 * @param bool  $detached Whether the visitor's response is finished.
 * @return void
 */
function aivt_send_hit( $conn, $hit, $detached ) {
	$started  = microtime( true );
	$response = aivt_post(
		$conn,
		array(
			'v'      => 1,
			'source' => 'wordpress',
			'hits'   => array( $hit ),
		),
		$detached,
		$detached ? 3 : 1
	);
	$elapsed  = microtime( true ) - $started;

	if ( $elapsed >= ( $detached ? 2.5 : 0.9 ) ) {
		aivt_pause();
		return;
	}

	if ( ! $detached ) {
		return; // A non-blocking call never sees the answer.
	}

	if ( is_wp_error( $response ) ) {
		aivt_pause();
		return;
	}

	$code = (int) wp_remote_retrieve_response_code( $response );

	if ( 401 === $code || 403 === $code ) {
		aivt_update_state( array( 'refused' => aivt_fingerprint( $conn['key'] ) ) );
	} elseif ( 429 === $code || 503 === $code ) {
		aivt_pause( (int) wp_remote_retrieve_header( $response, 'retry-after' ) );
	}
}

/**
 * The page caches found on this site. Pages they serve never run WordPress.
 *
 * @return array<string, string> Labels keyed by id.
 */
function aivt_detect_cache() {
	$found  = array();
	$caches = array(
		'wp-rocket'      => array( 'WP_ROCKET_VERSION', 'WP Rocket' ),
		'litespeed'      => array( 'LSCWP_V', 'LiteSpeed Cache' ),
		'w3tc'           => array( 'W3TC_VERSION', 'W3 Total Cache' ),
		'wp-super-cache' => array( 'WPCACHEHOME', 'WP Super Cache' ),
		'cache-enabler'  => array( 'CACHE_ENABLER_VERSION', 'Cache Enabler' ),
		'sg-optimizer'   => array( 'SiteGround_Optimizer\VERSION', 'SiteGround Speed Optimizer' ),
		'breeze'         => array( 'BREEZE_VERSION', 'Breeze' ),
		'hummingbird'    => array( 'WPHB_VERSION', 'Hummingbird' ),
		'wp-engine'      => array( 'WPE_APIKEY', 'WP Engine' ),
		'kinsta'         => array( 'KINSTAMU_VERSION', 'Kinsta' ),
	);

	foreach ( $caches as $id => $cache ) {
		if ( defined( $cache[0] ) ) {
			$found[ $id ] = $cache[1];
		}
	}

	if ( class_exists( 'WpFastestCache', false ) ) {
		$found['wp-fastest-cache'] = 'WP Fastest Cache';
	}

	if ( ! $found && defined( 'WP_CACHE' ) && WP_CACHE ) {
		$found['page-cache'] = __( 'a page cache (WP_CACHE is on)', 'ai-visits-tracker' );
	}

	return $found;
}

/**
 * Versions and cache facts sent with tests and the daily heartbeat.
 *
 * @return array
 */
function aivt_meta() {
	return array(
		'plugin' => AIVT_VERSION,
		'wp'     => (string) get_bloginfo( 'version' ),
		'php'    => PHP_VERSION,
		'cache'  => substr( implode( ',', array_keys( aivt_detect_cache() ) ), 0, 64 ),
	);
}

/**
 * Sends a test event (used by the Send test button and the daily heartbeat) and records the answer.
 *
 * @param array $conn    Connection.
 * @param int   $timeout Seconds.
 * @return array{ok: bool, message: string}
 */
function aivt_send_test( $conn, $timeout ) {
	$response = aivt_post(
		$conn,
		array(
			'v'      => 1,
			'source' => 'wordpress',
			'test'   => true,
			'meta'   => aivt_meta(),
		),
		true,
		$timeout
	);

	if ( is_wp_error( $response ) ) {
		$message = sprintf(
			/* translators: %s: error message. */
			__( 'The test could not reach the server: %s', 'ai-visits-tracker' ),
			$response->get_error_message()
		);

		if ( defined( 'WP_HTTP_BLOCK_EXTERNAL' ) && WP_HTTP_BLOCK_EXTERNAL ) {
			$message .= ' ' . __( 'This site blocks outgoing requests (WP_HTTP_BLOCK_EXTERNAL). Add the endpoint host to WP_ACCESSIBLE_HOSTS in wp-config.php.', 'ai-visits-tracker' );
		}

		return array(
			'ok'      => false,
			'message' => $message,
		);
	}

	$code = (int) wp_remote_retrieve_response_code( $response );

	if ( 200 === $code || 202 === $code ) {
		$data = json_decode( (string) wp_remote_retrieve_body( $response ), true );
		$site = is_array( $data ) && isset( $data['site'] ) && is_string( $data['site'] ) ? sanitize_text_field( $data['site'] ) : '';

		aivt_update_state(
			array(
				'refused' => '',
				'ok_at'   => time(),
				'site'    => substr( $site, 0, 253 ),
			)
		);
		delete_transient( 'aivt_pause' );

		if ( '' === $site ) {
			$message = __( 'Connected. The server accepted the key.', 'ai-visits-tracker' );
		} else {
			/* translators: %s: site host name. */
			$message = sprintf( __( 'Connected. The server accepted the key for %s.', 'ai-visits-tracker' ), $site );
		}

		return array(
			'ok'      => true,
			'message' => $message,
		);
	}

	if ( 401 === $code || 403 === $code ) {
		aivt_update_state( array( 'refused' => aivt_fingerprint( $conn['key'] ) ) );

		return array(
			'ok'      => false,
			'message' => __( 'The server refused the key. The site may be paused, or the key was replaced. Download the plugin again from your AI Visits setup page, or paste the new key.', 'ai-visits-tracker' ),
		);
	}

	if ( 429 === $code ) {
		$message = __( 'The server is busy. Try again in a minute.', 'ai-visits-tracker' );
	} elseif ( 503 === $code ) {
		$message = __( 'The server is not taking data right now. Try again later.', 'ai-visits-tracker' );
	} else {
		/* translators: %d: HTTP status code. */
		$message = sprintf( __( 'The server answered with status %d.', 'ai-visits-tracker' ), $code );
	}

	return array(
		'ok'      => false,
		'message' => $message,
	);
}

/**
 * Refreshes the token list from <endpoint>/patterns. Only plain tokens are kept.
 *
 * @param array $conn Connection.
 * @return bool
 */
function aivt_refresh_patterns( $conn ) {
	$response = aivt_remote(
		'GET',
		$conn['endpoint'] . '/patterns',
		array(
			'timeout'             => 5,
			'redirection'         => 0,
			'limit_response_size' => 262144,
		)
	);

	if ( is_wp_error( $response ) || 200 !== (int) wp_remote_retrieve_response_code( $response ) ) {
		return false;
	}

	$data   = json_decode( (string) wp_remote_retrieve_body( $response ), true );
	$tokens = is_array( $data ) && isset( $data['tokens'] ) ? aivt_clean_tokens( $data['tokens'] ) : array();

	if ( ! $tokens ) {
		return false;
	}

	update_option(
		'aivt_patterns',
		array(
			'v'      => isset( $data['v'] ) && is_scalar( $data['v'] ) ? substr( sanitize_text_field( (string) $data['v'] ), 0, 32 ) : '',
			'tokens' => $tokens,
			'at'     => time(),
		)
	);

	return true;
}

/**
 * The daily run: refresh the token list, then send the heartbeat.
 *
 * @return void
 */
function aivt_daily() {
	$conn = aivt_connection();

	if ( ! $conn ) {
		return;
	}

	aivt_update_state( array( 'daily_at' => time() ) );
	aivt_refresh_patterns( $conn );
	aivt_send_test( $conn, 5 );
}
add_action( 'aivt_daily', 'aivt_daily' );

/**
 * Whether the daily run is due (checked with the autoloaded state, so it costs no query).
 *
 * @return bool
 */
function aivt_daily_due() {
	$state = aivt_state();

	return time() - (int) $state['daily_at'] >= DAY_IN_SECONDS;
}

/**
 * Takes the daily run for this request, unless another request took it in the last 15 minutes.
 *
 * @return bool
 */
function aivt_take_daily_lock() {
	if ( false !== get_transient( 'aivt_daily_lock' ) ) {
		return false;
	}

	set_transient( 'aivt_daily_lock', 1, 15 * MINUTE_IN_SECONDS );

	return true;
}

/**
 * At the very end of the request: report an AI bot hit, and do the daily run when it is due.
 *
 * People's visits stop at the first check. Nothing here can change the response.
 *
 * @return void
 */
function aivt_shutdown() {
	if ( wp_doing_ajax() || wp_doing_cron() || aivt_is_cli() ) {
		return;
	}

	// With "Report AI bot visits from WordPress" off (another tracker reports the bots), no hit is
	// sent. The daily token refresh and heartbeat still run.
	$hit   = ( aivt_settings()['bots'] && aivt_is_tracked_request() ) ? aivt_current_hit() : null;
	$daily = aivt_daily_due();

	if ( null === $hit && ! $daily ) {
		return;
	}

	$conn = aivt_connection();

	if ( ! $conn ) {
		return;
	}

	$send  = null !== $hit && ! aivt_is_paused() && ! aivt_key_refused( $conn );
	$daily = $daily && aivt_take_daily_lock();

	if ( ! $send && ! $daily ) {
		return;
	}

	$detached = aivt_finish_request();

	if ( $send ) {
		aivt_send_hit( $conn, $hit, $detached );
	}

	if ( $daily ) {
		if ( $detached ) {
			aivt_daily();
		} elseif ( ! wp_next_scheduled( 'aivt_daily' ) ) {
			// The visitor is still connected: let WP-Cron do it in its own request.
			wp_schedule_single_event( time(), 'aivt_daily' );
		}
	}
}
add_action( 'shutdown', 'aivt_shutdown', PHP_INT_MAX );

/**
 * Registers the settings (saved through options.php, which checks the nonce and manage_options).
 *
 * @return void
 */
function aivt_register_settings() {
	register_setting(
		'aivt',
		'aivt_settings',
		array(
			'type'              => 'array',
			'sanitize_callback' => 'aivt_sanitize_settings',
			'show_in_rest'      => false,
		)
	);
}
add_action( 'admin_init', 'aivt_register_settings' );

/**
 * Whether an endpoint may be saved: https (http only on a local or development site), and
 * on a live site a public address that wp_safe_remote_post() will call.
 *
 * @param string $endpoint Cleaned endpoint (aivt_clean_endpoint()).
 * @return bool
 */
function aivt_endpoint_allowed( $endpoint ) {
	if ( '' === $endpoint ) {
		return false;
	}

	if ( aivt_is_dev_site() ) {
		return true;
	}

	return 0 === stripos( $endpoint, 'https://' ) && false !== wp_http_validate_url( $endpoint . '/collect' );
}

/**
 * Sanitizes the settings form. An empty key field keeps the saved key; an empty endpoint clears both.
 *
 * @param mixed $input Submitted values.
 * @return array
 */
function aivt_sanitize_settings( $input ) {
	$old   = aivt_settings();
	$input = is_array( $input ) ? $input : array();

	$endpoint = isset( $input['endpoint'] ) ? aivt_clean_endpoint( sanitize_text_field( (string) $input['endpoint'] ) ) : $old['endpoint'];
	$key      = isset( $input['key'] ) ? trim( sanitize_text_field( (string) $input['key'] ) ) : '';
	$public   = isset( $input['public_key'] ) ? trim( sanitize_text_field( (string) $input['public_key'] ) ) : $old['public_key'];

	// A refused endpoint keeps the saved one: http (the key would travel in clear text) or a local or private address.
	if ( isset( $input['endpoint'] ) && '' !== $endpoint && ! aivt_endpoint_allowed( $endpoint ) ) {
		$endpoint = '';
	}

	if ( isset( $input['endpoint'] ) && '' !== trim( (string) $input['endpoint'] ) && '' === $endpoint ) {
		add_settings_error( 'aivt_settings', 'aivt_endpoint', __( 'The endpoint must be a public web address that starts with https://. It was not saved.', 'ai-visits-tracker' ) );
		$endpoint = $old['endpoint'];
	}

	if ( '' === $key ) {
		$key = $old['key'];
	} elseif ( '' === aivt_clean_key( $key ) ) {
		add_settings_error( 'aivt_settings', 'aivt_key', __( 'The key must start with aiv_sk_. It was not saved.', 'ai-visits-tracker' ) );
		$key = $old['key'];
	}

	if ( '' !== $public && '' === aivt_clean_public_key( $public ) ) {
		add_settings_error( 'aivt_settings', 'aivt_public_key', __( 'The visitor tag key must start with aiv_pk_. It was not saved.', 'ai-visits-tracker' ) );
		$public = $old['public_key'];
	}

	if ( '' === $endpoint ) {
		$key = '';
	}

	return array(
		'endpoint'    => $endpoint,
		'key'         => $key,
		'public_key'  => $public,
		'tag_enabled' => ! empty( $input['tag_enabled'] ),
		'bots'        => ! empty( $input['bots'] ),
	);
}

/**
 * Adds Settings > AI Visits.
 *
 * @return void
 */
function aivt_admin_menu() {
	add_options_page(
		__( 'AI Visits', 'ai-visits-tracker' ),
		__( 'AI Visits', 'ai-visits-tracker' ),
		'manage_options',
		'ai-visits-tracker',
		'aivt_render_settings_page'
	);
}
add_action( 'admin_menu', 'aivt_admin_menu' );

/**
 * Adds a Settings link on the Plugins screen.
 *
 * @param string[] $links Action links.
 * @return string[]
 */
function aivt_action_links( $links ) {
	$url = admin_url( 'options-general.php?page=ai-visits-tracker' );

	array_unshift( $links, sprintf( '<a href="%1$s">%2$s</a>', esc_url( $url ), esc_html__( 'Settings', 'ai-visits-tracker' ) ) );

	return $links;
}
add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), 'aivt_action_links' );

/**
 * Handles the Send test button.
 *
 * @return void
 */
function aivt_handle_send_test() {
	if ( ! current_user_can( 'manage_options' ) ) {
		wp_die( esc_html__( 'You are not allowed to do this.', 'ai-visits-tracker' ), '', array( 'response' => 403 ) );
	}

	check_admin_referer( 'aivt_send_test' );

	$conn   = aivt_connection();
	$result = $conn
		? aivt_send_test( $conn, 10 )
		: array(
			'ok'      => false,
			'message' => __( 'Add the endpoint and the key first.', 'ai-visits-tracker' ),
		);

	$result['at'] = time();
	aivt_update_state( array( 'test' => $result ) );

	wp_safe_redirect( admin_url( 'options-general.php?page=ai-visits-tracker' ) );
	exit;
}
add_action( 'admin_post_aivt_send_test', 'aivt_handle_send_test' );

/**
 * The connection status shown on the settings page.
 *
 * @param array|null $conn  Connection.
 * @param array      $state State.
 * @return array{class: string, text: string}
 */
function aivt_status( $conn, $state ) {
	if ( ! $conn ) {
		return array(
			'class' => 'notice-warning',
			'text'  => __( 'Not connected. Add the endpoint and the key below, or download the plugin again from your AI Visits setup page.', 'ai-visits-tracker' ),
		);
	}

	if ( aivt_key_refused( $conn ) ) {
		return array(
			'class' => 'notice-error',
			'text'  => __( 'The server refused the key, so nothing is sent. Download the plugin again from your AI Visits setup page, or paste the new key below. Then send a test.', 'ai-visits-tracker' ),
		);
	}

	if ( aivt_is_paused() ) {
		return array(
			'class' => 'notice-warning',
			'text'  => __( 'Sending is paused for a few minutes because the server was busy or slow.', 'ai-visits-tracker' ),
		);
	}

	if ( (int) $state['ok_at'] > 0 ) {
		return array(
			'class' => 'notice-success',
			'text'  => sprintf(
				/* translators: %s: time since the last reply, like "3 hours". */
				__( 'Connected. Last reply from the server: %s ago.', 'ai-visits-tracker' ),
				human_time_diff( (int) $state['ok_at'] )
			),
		);
	}

	return array(
		'class' => 'notice-info',
		'text'  => __( 'Ready. Send a test to check the connection.', 'ai-visits-tracker' ),
	);
}

/**
 * Renders Settings > AI Visits.
 *
 * @return void
 */
function aivt_render_settings_page() {
	if ( ! current_user_can( 'manage_options' ) ) {
		return;
	}

	$settings = aivt_settings();
	$conn     = aivt_connection();
	$state    = aivt_state();
	$status   = aivt_status( $conn, $state );
	$caches   = aivt_detect_cache();
	$locked   = defined( 'AIVT_ENDPOINT' ) && defined( 'AIVT_KEY' );
	$test     = is_array( $state['test'] ) ? $state['test'] : array();
	$sources  = array(
		'constant' => __( 'The connection settings come from wp-config.php (AIVT_ENDPOINT and AIVT_KEY).', 'ai-visits-tracker' ),
		'option'   => __( 'The connection settings come from this page.', 'ai-visits-tracker' ),
		'file'     => __( 'The connection settings come with the plugin file (aivt-config.php).', 'ai-visits-tracker' ),
	);
	$key_hint = $conn ? '...' . substr( $conn['key'], -4 ) : '';
	?>
	<div class="wrap">
		<h1><?php esc_html_e( 'AI Visits', 'ai-visits-tracker' ); ?></h1>
		<p><?php esc_html_e( 'Counts the visits of AI crawlers and assistants, like ChatGPT, Claude, Perplexity and Gemini, and the people that AI assistants send to this site.', 'ai-visits-tracker' ); ?></p>

		<h2><?php esc_html_e( 'Connection', 'ai-visits-tracker' ); ?></h2>
		<div class="notice inline <?php echo esc_attr( $status['class'] ); ?>"><p><?php echo esc_html( $status['text'] ); ?></p></div>
		<?php if ( $conn ) : ?>
			<p>
				<?php echo esc_html( $sources[ $conn['from'] ] ); ?>
				<?php if ( '' !== (string) $state['site'] ) : ?>
					<?php
					/* translators: %s: site host name. */
					echo esc_html( sprintf( __( 'Site: %s.', 'ai-visits-tracker' ), (string) $state['site'] ) );
					?>
				<?php endif; ?>
			</p>
		<?php endif; ?>

		<?php if ( $caches ) : ?>
			<div class="notice notice-warning inline">
				<p>
					<?php
					echo esc_html(
						sprintf(
							/* translators: %s: page cache names, like "WP Rocket". */
							__( 'Page cache found: %s. Pages served from the cache do not run WordPress, so AI bot visits to them are not counted here. The Cloudflare option on your AI Visits setup page counts every visit, cached or not. If you add the Cloudflare Worker, keep this plugin for the visitor tag and turn off Report AI bot visits from WordPress below, so bot visits are not counted twice.', 'ai-visits-tracker' ),
							implode( ', ', $caches )
						)
					);
					?>
				</p>
			</div>
		<?php endif; ?>

		<form method="post" action="options.php">
			<?php settings_fields( 'aivt' ); ?>
			<table class="form-table" role="presentation">
				<tr>
					<th scope="row"><label for="aivt-endpoint"><?php esc_html_e( 'Endpoint', 'ai-visits-tracker' ); ?></label></th>
					<td>
						<input type="url" id="aivt-endpoint" class="regular-text code" name="aivt_settings[endpoint]" value="<?php echo esc_attr( $settings['endpoint'] ); ?>" placeholder="https://" <?php disabled( $locked ); ?>>
						<p class="description"><?php esc_html_e( 'It must start with https://. Leave the endpoint empty to use the settings that came with the plugin file.', 'ai-visits-tracker' ); ?></p>
					</td>
				</tr>
				<tr>
					<th scope="row"><label for="aivt-key"><?php esc_html_e( 'Server key', 'ai-visits-tracker' ); ?></label></th>
					<td>
						<input type="password" id="aivt-key" class="regular-text code" name="aivt_settings[key]" value="" autocomplete="new-password" placeholder="aiv_sk_..." <?php disabled( $locked ); ?>>
						<p class="description">
							<?php if ( '' !== $key_hint ) : ?>
								<?php
								/* translators: %s: last characters of the key, like "...a1b2". */
								echo esc_html( sprintf( __( 'Key in use: aiv_sk_%s.', 'ai-visits-tracker' ), $key_hint ) );
								?>
							<?php endif; ?>
							<?php esc_html_e( 'Paste a new key to replace it. Leave the field empty to keep the current key.', 'ai-visits-tracker' ); ?>
						</p>
					</td>
				</tr>
				<tr>
					<th scope="row"><?php esc_html_e( 'AI bots', 'ai-visits-tracker' ); ?></th>
					<td>
						<label for="aivt-bots">
							<input type="checkbox" id="aivt-bots" name="aivt_settings[bots]" value="1" <?php checked( $settings['bots'] ); ?>>
							<?php esc_html_e( 'Report AI bot visits from WordPress', 'ai-visits-tracker' ); ?>
						</label>
						<p class="description"><?php esc_html_e( 'Turn this off when a Cloudflare Worker or another server tracker already reports this site, so bot visits are not counted twice. The visitor tag keeps working.', 'ai-visits-tracker' ); ?></p>
					</td>
				</tr>
				<tr>
					<th scope="row"><?php esc_html_e( 'Visitors from AI', 'ai-visits-tracker' ); ?></th>
					<td>
						<label for="aivt-tag-enabled">
							<input type="checkbox" id="aivt-tag-enabled" name="aivt_settings[tag_enabled]" value="1" <?php checked( $settings['tag_enabled'] ); ?>>
							<?php esc_html_e( 'Count visitors sent by AI assistants', 'ai-visits-tracker' ); ?>
						</label>
						<p class="description"><?php esc_html_e( 'Adds a small script to every page. It sends one beacon when a visitor comes from an AI assistant like ChatGPT or Perplexity. No cookies.', 'ai-visits-tracker' ); ?></p>
					</td>
				</tr>
				<tr>
					<th scope="row"><label for="aivt-public-key"><?php esc_html_e( 'Visitor tag key', 'ai-visits-tracker' ); ?></label></th>
					<td>
						<input type="text" id="aivt-public-key" class="regular-text code" name="aivt_settings[public_key]" value="<?php echo esc_attr( $settings['public_key'] ); ?>" placeholder="aiv_pk_...">
						<p class="description"><?php esc_html_e( 'Only needed when the plugin file came without settings. Leave it empty to use the key from the plugin file.', 'ai-visits-tracker' ); ?></p>
					</td>
				</tr>
			</table>
			<?php submit_button(); ?>
		</form>

		<h2><?php esc_html_e( 'Send test', 'ai-visits-tracker' ); ?></h2>
		<p><?php esc_html_e( 'Sends a test event with the key, so you can check the connection after a change.', 'ai-visits-tracker' ); ?></p>
		<?php if ( ! empty( $test['at'] ) ) : ?>
			<div class="notice inline <?php echo esc_attr( empty( $test['ok'] ) ? 'notice-error' : 'notice-success' ); ?>">
				<p>
					<?php
					echo esc_html(
						sprintf(
							/* translators: 1: time since the test, like "2 minutes", 2: result. */
							__( 'Last test, %1$s ago: %2$s', 'ai-visits-tracker' ),
							human_time_diff( (int) $test['at'] ),
							isset( $test['message'] ) ? (string) $test['message'] : ''
						)
					);
					?>
				</p>
			</div>
		<?php endif; ?>
		<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>">
			<input type="hidden" name="action" value="aivt_send_test">
			<?php wp_nonce_field( 'aivt_send_test' ); ?>
			<?php submit_button( __( 'Send test', 'ai-visits-tracker' ), 'secondary', 'aivt-send-test', false ); ?>
		</form>
	</div>
	<?php
}

/**
 * Activation: remember the uninstall callback and run the daily tasks soon.
 *
 * @return void
 */
function aivt_activate() {
	register_uninstall_hook( __FILE__, 'aivt_uninstall' );
	aivt_update_state( array( 'daily_at' => 0 ) );
}
register_activation_hook( __FILE__, 'aivt_activate' );

/**
 * Deactivation: stop the scheduled daily run.
 *
 * @return void
 */
function aivt_deactivate() {
	wp_clear_scheduled_hook( 'aivt_daily' );
	delete_transient( 'aivt_daily_lock' );
}
register_deactivation_hook( __FILE__, 'aivt_deactivate' );

/**
 * Uninstall: delete every option and transient of the plugin (on every site of a network).
 *
 * @return void
 */
function aivt_uninstall() {
	$sites = is_multisite() ? get_sites(
		array(
			'fields' => 'ids',
			'number' => 0,
		)
	) : array( 0 );

	foreach ( $sites as $site_id ) {
		if ( $site_id ) {
			switch_to_blog( $site_id );
		}

		delete_option( 'aivt_settings' );
		delete_option( 'aivt_state' );
		delete_option( 'aivt_patterns' );
		delete_transient( 'aivt_pause' );
		delete_transient( 'aivt_daily_lock' );
		wp_clear_scheduled_hook( 'aivt_daily' );

		if ( $site_id ) {
			restore_current_blog();
		}
	}
}

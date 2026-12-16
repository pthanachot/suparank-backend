/**
 * AI Visits: install snippets for client websites (aiv/SPEC.md sections 5, 6,
 * decisions D5, D9, D17). Lane C owns the code text; services/aiVisits/
 * install.js serves the result as InstallResponse.snippets.
 *
 * build({ collectUrl, tagUrl, publicKey, secret, tokens, hosts })
 *   -> { tag, cloudflare, nextjs, nextjsMiddleware, express, php, curl, wpConfig }
 *
 * Plain strings, ready to paste. Rules every snippet follows:
 *  - Server snippets (cloudflare, nextjs, nextjsMiddleware, express, php)
 *    report AI BOT hits only (D5): a request counts when its lower-cased
 *    User-Agent contains one of the literal tokens (catalog.trackerTokens(),
 *    which includes 'aivisitscheck' for the install check, D9) or it carries
 *    a Signature-Agent header. AI referral visits come from the visitor tag only.
 *  - Body = the POST /collect contract: { v: 1, source, hits: [{ ua, path,
 *    status, ip, ts, host, sig, method }] } (+ cfip/xff where a proxy can hide
 *    the address), Bearer server key. ts is epoch milliseconds.
 *  - ip is the address that connected (Express: req.socket, never req.ip,
 *    which "trust proxy" lets the visitor set; PHP: REMOTE_ADDR). Next.js has
 *    no socket, so its ip is the LAST X-Forwarded-For entry, the one the
 *    nearest proxy (Vercel, nginx) wrote. xff is the whole X-Forwarded-For
 *    chain, so the ingest can walk it from the right (review C20; proxies
 *    append the address they saw). When the chain is longer than XFF_MAX
 *    characters its END is kept, cut at an entry, because the left side is
 *    what the visitor sent (ipRanges.capXff does the same).
 *  - Next.js: nextjs is proxy.ts (Next.js 16), nextjsMiddleware is
 *    middleware.ts (Next.js 15 or older). Both use a default export, which
 *    every Next.js version from 12.2 to 16 accepts in either file name.
 *  - The php snippet is its own file (ai-visits.php) loaded with one require
 *    line; its first comment is that line. It pauses after a failed call.
 *  - The path never carries the query string (it can hold emails or tokens),
 *    except on the install check's own request (UA contains aivisitscheck):
 *    its query is only ?aiv_check=<nonce>, which the ingest matches
 *    (ingest.checkNonce), so a client server with a slow clock still passes.
 *  - Cookies and Authorization headers of the visit are never forwarded: the
 *    report sends only the headers listed in the snippet.
 *  - Fail open: reporting runs after (or beside) the response, errors are
 *    swallowed, and the visitor's response is never blocked or changed.
 *  - Comment headers say "AI Visits" and never name the platform (white-label
 *    agencies hand these to their clients). No em or en dashes.
 *
 * `hosts` is accepted for the install endpoint's convenience and is not used:
 * server snippets carry bot hits only, and the visitor tag builds its own
 * assistant host list (tagScript.js).
 */

const SOURCES = { cloudflare: 'cloudflare', nextjs: 'nextjs', express: 'node', php: 'php', curl: 'api' };
const CHECK_TOKEN = 'aivisitscheck';
// Longest X-Forwarded-For chain a tracker sends (its end is kept).
const XFF_MAX = 300;
// The php snippet's file name and the one line that loads it (C2).
const PHP_FILE = 'ai-visits.php';
const PHP_REQUIRE = `require __DIR__ . '/${PHP_FILE}';`;
// The php snippet pauses for 5 minutes after a timeout or a busy answer, and for
// 1 hour after a refused key (401 or 403).
const PHP_PAUSE_SECONDS = 300;
const PHP_REFUSED_SECONDS = 3600;
// Plain lower-case literals only (the plugin's rule too): tokens are matched as
// substrings, never as regex, and a very short token would match everyone.
const TOKEN_RE = /^[a-z0-9 ._-]{3,64}$/;

/** Unique, lower-case, safe tokens; always includes the install check token. */
function cleanTokens(tokens) {
  let list = Array.isArray(tokens) ? tokens : null;
  if (!list || !list.length) {
    try {
      // Lane A's catalog is the source of truth; install.js normally passes it in.
      list = require('./catalog').trackerTokens();
    } catch {
      list = [];
    }
  }
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const token = raw.trim().toLowerCase();
    if (TOKEN_RE.test(token) && !out.includes(token)) out.push(token);
  }
  if (!out.includes(CHECK_TOKEN)) out.push(CHECK_TOKEN);
  return out;
}

/** A JavaScript string literal. */
const js = (value) => JSON.stringify(String(value == null ? '' : value));

/** A PHP single-quoted string literal. */
const php = (value) => `'${String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** A POSIX shell single-quoted word. */
const sh = (value) => `'${String(value == null ? '' : value).replace(/'/g, "'\\''")}'`;

/** An HTML attribute value (between double quotes). */
const attr = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

/** List items (already literals) wrapped into lines of at most `width` characters. */
function wrap(items, indent, width = 100) {
  const lines = [];
  let line = '';
  for (const item of items) {
    const next = line ? `${line} ${item},` : `${indent}${item},`;
    if (line && next.length > width) {
      lines.push(line);
      line = `${indent}${item},`;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

/** The ingest base for the WordPress plugin: the collect URL without /collect. */
function ingestBase(collectUrl) {
  return String(collectUrl || '').replace(/\/+$/, '').replace(/\/collect$/, '');
}

const JS_NOTE = [
  '// Only AI bot hits are sent: user agent, path (no query string), status, IP addresses, host.',
  '// Cookies and Authorization headers are never sent. The response is never blocked or changed.',
];

/**
 * A JavaScript expression: the string variable `name` (an X-Forwarded-For
 * chain) with at most XFF_MAX characters, its end kept and cut at an entry.
 */
const jsChain = (name) => `${name}.length > ${XFF_MAX} ? ${name}.slice(-${XFF_MAX}).replace(/^[^,]*,?/, "") : ${name}`;

/** The constants every JavaScript snippet starts with. */
function jsConstants({ collectUrl, secret, tokens }, keyFromEnv) {
  const key = keyFromEnv ? `process.env.AI_VISITS_KEY || ${js(secret)}` : js(secret);
  return `const AIV_URL = ${js(collectUrl)};
const AIV_KEY = ${key};
const AIV_TOKENS = [
${wrap(tokens.map(js), '  ')}
];
// The install check's own request keeps its query (?aiv_check=...), which only holds the check id.
const AIV_CHECK = ${js(CHECK_TOKEN)};`;
}

function cloudflareSnippet(input) {
  return `// AI Visits: Cloudflare Worker that reports AI bot visits to your AI Visits dashboard.
// It runs before the Cloudflare cache, so cached pages are counted too.
// 1. Cloudflare dashboard > Workers & Pages > Create > Worker. Replace the code with this file and deploy.
// 2. Add routes that cover the whole site, both example.com/* and www.example.com/*
//    (or *example.com/* for every subdomain). The routes must cover the address your site opens on,
//    and the DNS records must be proxied.
// 3. Set each route's request limit failure mode to "Fail open", so visitors still reach the site
//    if the Worker fails or the daily limit is reached.
// The Workers Free plan allows 100,000 requests per day. Every request on the routes counts, not only bots.
${JS_NOTE.join('\n')}

${jsConstants(input, false)}

export default {
  async fetch(request, env, ctx) {
    ctx.passThroughOnException();
    const response = await fetch(request);
    try {
      const ua = request.headers.get("user-agent") || "";
      const sig = request.headers.get("signature-agent");
      const low = ua.toLowerCase();
      if (sig || AIV_TOKENS.some((token) => low.includes(token))) {
        const url = new URL(request.url);
        const hit = {
          ua: ua.slice(0, 512),
          path: url.pathname + (low.includes(AIV_CHECK) ? url.search : ""),
          status: response.status,
          ip: request.headers.get("cf-connecting-ip") || "",
          ts: Date.now(),
          host: url.hostname,
          sig: sig ? sig.slice(0, 200) : null,
          method: request.method,
        };
        ctx.waitUntil(
          fetch(AIV_URL, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + AIV_KEY },
            body: JSON.stringify({ v: 1, source: ${js(SOURCES.cloudflare)}, hits: [hit] }),
          }).catch(() => {})
        );
      }
    } catch {
      // Never let reporting break the site.
    }
    return response;
  },
};
`;
}

/**
 * The Next.js tracker. `file` is 'proxy' (proxy.ts, Next.js 16) or
 * 'middleware' (middleware.ts, Next.js 15 or older). Both use a default
 * export: Next.js runs `proxy` or `middleware`, else the default function, so
 * the file works under either name on Next.js 12.2 to 16 (C17).
 */
function nextjsSnippet(input, file = 'proxy') {
  const proxy = file === 'proxy';
  const header = proxy
    ? `// AI Visits: Next.js proxy that reports AI bot visits to your AI Visits dashboard.
// Next.js 16: save this file as proxy.ts in the project root (or in src/ if you use it).
// Next.js 15 or older: save it as middleware.ts.
// Already have a proxy or middleware file? Copy reportAiVisit into it and call reportAiVisit(request, event) first.
// A proxy runs before the page renders, so the status code is sent as 0 (unknown).`
    : `// AI Visits: Next.js middleware that reports AI bot visits to your AI Visits dashboard.
// Next.js 15 or older (12.2 and newer): save this file as middleware.ts in the project root (or in src/ if you use it).
// Next.js 16: use the proxy.ts version instead.
// Already have a middleware file? Copy reportAiVisit into it and call reportAiVisit(request, event) first.
// Middleware runs before the page renders, so the status code is sent as 0 (unknown).`;
  return `${header}
${JS_NOTE.join('\n')}
// The key can also come from the AI_VISITS_KEY environment variable.
import { NextResponse } from "next/server";
import type { NextFetchEvent, NextRequest } from "next/server";

${jsConstants(input, true)}

function reportAiVisit(request: NextRequest, event: NextFetchEvent) {
  try {
    const ua = request.headers.get("user-agent") || "";
    const sig = request.headers.get("signature-agent");
    const low = ua.toLowerCase();
    if (!sig && !AIV_TOKENS.some((token) => low.includes(token))) return;
    const url = new URL(request.url);
    // Each proxy adds the address it saw at the end of X-Forwarded-For. The last entry is the
    // visitor on Vercel and behind one proxy; the visitor can only write the start of the chain.
    const forwarded = request.headers.get("x-forwarded-for") || "";
    const hit = {
      ua: ua.slice(0, 512),
      path: url.pathname + (low.includes(AIV_CHECK) ? url.search : ""),
      status: 0,
      ip: (forwarded.split(",").pop() || "").trim(),
      cfip: request.headers.get("cf-connecting-ip") || "",
      xff: ${jsChain('forwarded')},
      ts: Date.now(),
      host: url.hostname,
      sig: sig ? sig.slice(0, 200) : null,
      method: request.method,
    };
    event.waitUntil(
      fetch(AIV_URL, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + AIV_KEY },
        body: JSON.stringify({ v: 1, source: ${js(SOURCES.nextjs)}, hits: [hit] }),
      }).catch(() => {})
    );
  } catch {
    // Never let reporting break the site.
  }
}

export default function ${proxy ? 'proxy' : 'middleware'}(request: NextRequest, event: NextFetchEvent) {
  reportAiVisit(request, event);
  return NextResponse.next();
}

// Every path, robots.txt and llms.txt included. Build files and optimized images are skipped.
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
`;
}

function expressSnippet(input) {
  return `// AI Visits: Express middleware that reports AI bot visits to your AI Visits dashboard.
// Needs Node.js 18 or newer. Add it before your routes: app.use(aiVisits);
// It works behind a proxy or a load balancer as it is. It does not need the "trust proxy" setting.
// The hit is sent after the response is finished, so it never slows the page down.
${JS_NOTE.join('\n')}
// The key can also come from the AI_VISITS_KEY environment variable.
${jsConstants(input, true)}

function aiVisits(req, res, next) {
  try {
    const ua = String(req.headers["user-agent"] || "");
    const sig = req.headers["signature-agent"];
    const low = ua.toLowerCase();
    if (sig || AIV_TOKENS.some((token) => low.includes(token))) {
      const ts = Date.now();
      // The address that connected to this server, read now (the connection can close after the
      // response). req.ip is not used: with "trust proxy" on, the visitor can set it. A server on a
      // Unix socket (nginx proxy_pass to unix:, Passenger) has no address: its peer is a local proxy.
      const sock = req.socket || {};
      let ip = sock.remoteAddress || "";
      if (!ip && sock.server && typeof sock.server.address === "function" && typeof sock.server.address() === "string") {
        ip = "127.0.0.1";
      }
      res.on("finish", () => {
        try {
          const full = String(req.originalUrl || req.url || "/");
          // The whole X-Forwarded-For chain: each proxy adds the address it saw at the end, and the
          // AI Visits server picks the visitor's address from the right.
          const forwarded = String(req.headers["x-forwarded-for"] || "");
          const hit = {
            ua: ua.slice(0, 512),
            path: low.includes(AIV_CHECK) ? full : full.split("?")[0],
            status: res.statusCode,
            ip,
            cfip: String(req.headers["cf-connecting-ip"] || ""),
            xff: ${jsChain('forwarded')},
            ts,
            host: req.hostname || "",
            sig: sig ? String(sig).slice(0, 200) : null,
            method: req.method,
          };
          fetch(AIV_URL, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + AIV_KEY },
            body: JSON.stringify({ v: 1, source: ${js(SOURCES.express)}, hits: [hit] }),
            signal: AbortSignal.timeout(5000),
          }).catch(() => {});
        } catch {
          // Never let reporting break the site.
        }
      });
    }
  } catch {
    // Never let reporting break the site.
  }
  next();
}
`;
}

function phpSnippet({ collectUrl, secret, tokens }) {
  return `<?php
// ${PHP_REQUIRE}
// AI Visits: save this whole file as ${PHP_FILE} in the same folder as index.php. Do not paste it into index.php.
// Then add the require line above to index.php, right after its <?php line (and after any declare or namespace line).
/**
 * AI Visits: reports AI bot visits on a PHP site to your AI Visits dashboard.
 *
 * On WordPress, use the AI Visits Tracker plugin instead.
 * You can also load this file for every script with auto_prepend_file in php.ini or .user.ini.
 *
 * Only AI bot hits are sent: user agent, path (no query string), status, IP addresses, host.
 * The hit is sent after the page is done. Cookies and Authorization headers are never sent.
 * When the AI Visits server is slow or busy, sending pauses for 5 minutes.
 * Pages served from a page cache or a CDN never reach PHP, so they are not counted.
 */

if ( ! function_exists( 'aiv_report_hit' ) ) {
	/**
	 * Sends one AI bot hit. Runs as the very last shutdown function and never fails the page.
	 *
	 * @return void
	 */
	function aiv_report_hit() {
		try {
			$url    = ${php(collectUrl)};
			$key    = ${php(secret)};
			$tokens = array(
${wrap(tokens.map(php), '\t\t\t\t')}
			);

			$ua    = isset( $_SERVER['HTTP_USER_AGENT'] ) ? substr( (string) $_SERVER['HTTP_USER_AGENT'], 0, 512 ) : '';
			$sig   = isset( $_SERVER['HTTP_SIGNATURE_AGENT'] ) ? substr( (string) $_SERVER['HTTP_SIGNATURE_AGENT'], 0, 200 ) : '';
			$found = '' !== $sig;
			if ( ! $found && '' !== $ua ) {
				foreach ( $tokens as $token ) {
					if ( false !== stripos( $ua, $token ) ) {
						$found = true;
						break;
					}
				}
			}
			if ( ! $found || 'cli' === PHP_SAPI || ! function_exists( 'curl_init' ) ) {
				return;
			}

			// After a timeout or a busy answer, sending pauses for 5 minutes (1 hour after a refused key).
			// The pause is a small file in the temp folder. The install check still goes through.
			$check     = false !== stripos( $ua, ${php(CHECK_TOKEN)} );
			$pause     = rtrim( (string) sys_get_temp_dir(), '/' . DIRECTORY_SEPARATOR ) . '/aiv-pause-' . md5( $url . ' ' . $key );
			$paused_at = (int) @filemtime( $pause );
			if ( ! $check && $paused_at > time() - ${PHP_PAUSE_SECONDS} ) {
				return;
			}

			$status = http_response_code();
			$uri    = isset( $_SERVER['REQUEST_URI'] ) ? (string) $_SERVER['REQUEST_URI'] : '/';
			$parts  = explode( '?', $uri, 2 );
			// The install check's own request keeps its query (?aiv_check=...), which only holds the check id.
			$path   = $check ? $uri : $parts[0];
			// The whole X-Forwarded-For chain: each proxy adds the address it saw at the end, and the
			// AI Visits server picks the visitor's address from the right. A long chain keeps its end.
			$xff    = isset( $_SERVER['HTTP_X_FORWARDED_FOR'] ) ? (string) $_SERVER['HTTP_X_FORWARDED_FOR'] : '';
			if ( strlen( $xff ) > ${XFF_MAX} ) {
				$xff = (string) preg_replace( '/^[^,]*,?/', '', substr( $xff, -${XFF_MAX} ) );
			}
			$host   = isset( $_SERVER['HTTP_HOST'] ) ? strtolower( (string) preg_replace( '/:\\d+$/', '', (string) $_SERVER['HTTP_HOST'] ) ) : '';
			$hit    = array(
				'ua'     => $ua,
				'path'   => substr( $path, 0, 2048 ),
				'status' => is_int( $status ) ? $status : 0,
				'ip'     => isset( $_SERVER['REMOTE_ADDR'] ) ? (string) $_SERVER['REMOTE_ADDR'] : '',
				'cfip'   => isset( $_SERVER['HTTP_CF_CONNECTING_IP'] ) ? (string) $_SERVER['HTTP_CF_CONNECTING_IP'] : '',
				'xff'    => $xff,
				'ts'     => floor( microtime( true ) * 1000 ),
				'host'   => $host,
				'sig'    => $sig,
				'method' => isset( $_SERVER['REQUEST_METHOD'] ) ? (string) $_SERVER['REQUEST_METHOD'] : 'GET',
			);
			$flags  = defined( 'JSON_INVALID_UTF8_SUBSTITUTE' ) ? JSON_INVALID_UTF8_SUBSTITUTE : 0;
			$body   = json_encode( array( 'v' => 1, 'source' => ${php(SOURCES.php)}, 'hits' => array( $hit ) ), $flags );
			if ( false === $body ) {
				return;
			}

			// Finish the visitor's response first (PHP-FPM or LiteSpeed), so the report never slows the page.
			if ( function_exists( 'session_status' ) && PHP_SESSION_ACTIVE === session_status() ) {
				session_write_close();
			}
			$detached = false;
			if ( function_exists( 'fastcgi_finish_request' ) ) {
				$detached = fastcgi_finish_request();
			} elseif ( function_exists( 'litespeed_finish_request' ) ) {
				$detached = litespeed_finish_request();
			}

			// Without either function the visitor is still connected: keep the wait short.
			$curl = curl_init( $url );
			curl_setopt_array(
				$curl,
				array(
					CURLOPT_POST              => true,
					CURLOPT_POSTFIELDS        => $body,
					CURLOPT_HTTPHEADER        => array( 'Content-Type: application/json', 'Authorization: Bearer ' . $key ),
					CURLOPT_RETURNTRANSFER    => true,
					CURLOPT_FOLLOWLOCATION    => false,
					CURLOPT_NOSIGNAL          => true,
					CURLOPT_CONNECTTIMEOUT_MS => $detached ? 2000 : 500,
					CURLOPT_TIMEOUT_MS        => $detached ? 2000 : 1000,
				)
			);
			$started = microtime( true );
			curl_exec( $curl );
			$code = (int) curl_getinfo( $curl, CURLINFO_RESPONSE_CODE );
			if ( 401 === $code || 403 === $code ) {
				// The key was refused (it was replaced, or the site is paused): try again in 1 hour.
				@touch( $pause, time() + ${PHP_REFUSED_SECONDS - PHP_PAUSE_SECONDS} );
			} elseif ( curl_errno( $curl ) || 429 === $code || 503 === $code || microtime( true ) - $started >= ( $detached ? 1.5 : 0.9 ) ) {
				// A timeout, no connection, a busy server or a slow answer: pause for 5 minutes.
				@touch( $pause );
			} elseif ( $paused_at > 0 && $code >= 200 && $code < 300 ) {
				// The install check got through: sending starts again.
				@unlink( $pause );
			}
			if ( PHP_VERSION_ID < 80000 ) {
				curl_close( $curl );
			}
		} catch ( Exception $e ) {
			// Never let reporting break the site.
			return;
		} catch ( Throwable $e ) {
			return;
		}
	}

	register_shutdown_function(
		function () {
			// Registered from a shutdown function, so it runs after every other one.
			register_shutdown_function( 'aiv_report_hit' );
		}
	);
}
`;
}

function curlSnippet({ collectUrl, secret }) {
  return `# AI Visits: sends a test event with the server key. A working key answers {"ok":true,...}.
curl -sS -X POST ${sh(collectUrl)} \\
  -H ${sh(`Authorization: Bearer ${secret}`)} \\
  -H 'Content-Type: application/json' \\
  --data '{"v":1,"source":"${SOURCES.curl}","test":true}'
`;
}

function tagSnippet({ tagUrl, publicKey }) {
  return `<!-- AI Visits: counts the visitors that AI assistants send to this site. Add it to every page. -->
<script async src="${attr(tagUrl)}" data-key="${attr(publicKey)}"></script>
`;
}

function wpConfigSnippet({ collectUrl, secret }) {
  return `// AI Visits Tracker plugin: connection settings. Add them above the line "That's all, stop editing!".
define( 'AIVT_ENDPOINT', ${php(ingestBase(collectUrl))} );
define( 'AIVT_KEY', ${php(secret)} );
`;
}

/**
 * Every install snippet for one tracked site.
 *
 * @param {object} p
 * @param {string} p.collectUrl  full POST /collect URL (ingest base + '/collect')
 * @param {string} p.tagUrl      full GET /t.js URL
 * @param {string} p.publicKey   aiv_pk_... (visitor tag)
 * @param {string} p.secret      aiv_sk_... (server key, Bearer)
 * @param {string[]} [p.tokens]  catalog.trackerTokens(); read from the catalog when missing
 * @param {string[]} [p.hosts]   accepted, not used (see the header)
 */
function build({ collectUrl, tagUrl, publicKey, secret, tokens } = {}) {
  const input = {
    collectUrl: String(collectUrl || ''),
    tagUrl: String(tagUrl || ''),
    publicKey: String(publicKey || ''),
    secret: String(secret || ''),
    tokens: cleanTokens(tokens),
  };
  return {
    tag: tagSnippet(input),
    cloudflare: cloudflareSnippet(input),
    nextjs: nextjsSnippet(input, 'proxy'),
    nextjsMiddleware: nextjsSnippet(input, 'middleware'),
    express: expressSnippet(input),
    php: phpSnippet(input),
    curl: curlSnippet(input),
    wpConfig: wpConfigSnippet(input),
  };
}

module.exports = { build, cleanTokens, ingestBase, SOURCES, XFF_MAX, PHP_FILE, PHP_REQUIRE };

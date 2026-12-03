// =============================================================================
// lib/price-guard.js
// Verifica que el precio y los tags de una solicitud a /api/create-session
// coincidan con un botón realmente publicado en el sitio de Systeme.io.
//
// La fuente de verdad es la página publicada: el servidor lee el sitemap del
// sitio, descarga sus páginas y extrae la configuración (CFG) de cada botón que
// apunta a /api/create-session. Si la clienta cambia un precio en Systeme.io,
// el nuevo precio es válido apenas se publica; no hay tabla de precios que mantener.
//
// Variables de entorno:
//   PRICE_GUARD_SITEMAP_URL  p. ej. https://www.nbourchier.com/sitemap.xml
//   PRICE_GUARD_MODE         off | observe | enforce
//                            (por defecto: observe si hay sitemap, off si no)
// =============================================================================

const CACHE_TTL_MS = 5 * 60 * 1000; // la caché de botones publicados dura 5 minutos
const MIN_REFRESH_INTERVAL_MS = 30 * 1000; // como mucho un refresco forzado cada 30 s
const FETCH_TIMEOUT_MS = 5000;
const MAX_PAGES = 50;
const MAX_SITEMAPS = 10;
const API_MARKER = "/api/create-session";

let cache = { fetchedAt: 0, fingerprints: null, pages: 0 };
let inflight = null;

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------

export function getGuardConfig() {
	const sitemapUrl = String(process.env.PRICE_GUARD_SITEMAP_URL || "").trim();
	const rawMode = String(process.env.PRICE_GUARD_MODE || "").trim().toLowerCase();
	let mode = ["off", "observe", "enforce"].includes(rawMode)
		? rawMode
		: sitemapUrl
			? "observe"
			: "off";
	if (!sitemapUrl) mode = "off";
	return { sitemapUrl, mode };
}

// ---------------------------------------------------------------------------
// Huella de precio: lo que importa para el dinero y el acceso al producto
// ---------------------------------------------------------------------------

const toText = (v) => (v === undefined || v === null ? "" : String(v).trim());
const toCents = (v) => {
	const n = Number(v);
	return Number.isFinite(n) ? Math.round(n * 100) : NaN;
};

function hasOfferPayload(offer) {
	if (!offer || typeof offer !== "object") return false;
	return ["title", "description", "imageUrl", "image_url", "tag1", "tag2", "price", "discount", "regularPrice"]
		.some((k) => toText(offer[k]) !== "");
}

/**
 * Convierte un payload (del request o de un CFG publicado) en una huella comparable.
 * Incluye: tags y precio final del producto, y lo mismo de la oferta si existe.
 */
export function fingerprint(payload) {
	if (!payload || typeof payload !== "object") return null;
	const finalCents = toCents(payload.price) - (toCents(payload.discount || 0) || 0);
	if (!Number.isFinite(finalCents)) return null;
	const parts = [`t1=${toText(payload.tag1)}`, `t2=${toText(payload.tag2)}`, `p=${finalCents}`];
	if (hasOfferPayload(payload.offer)) {
		const o = payload.offer;
		const offerCents = toCents(o.price) - (toCents(o.discount || 0) || 0);
		parts.push(`ot1=${toText(o.tag1)}`, `ot2=${toText(o.tag2)}`, `op=${offerCents}`);
	}
	return parts.join("|");
}

// ---------------------------------------------------------------------------
// Extracción de los CFG publicados en el HTML
// ---------------------------------------------------------------------------

/** Systeme.io guarda el HTML del bloque también escapado dentro de JSON. */
function unescapeHtmlBlocks(html) {
	return html
		.replace(/\\r\\n|\\n|\\r/g, "\n")
		.replace(/\\t/g, " ")
		.replace(/\\"/g, '"')
		.replace(/\\\//g, "/");
}

/** Parser mínimo de literales de objeto JS: { clave: "texto", n: 1.5, o: { ... }, } */
function parseJsLiteral(src, start) {
	let i = start;
	const ws = () => {
		while (i < src.length) {
			if (/\s/.test(src[i])) i++;
			else if (src.startsWith("//", i)) i = src.indexOf("\n", i) === -1 ? src.length : src.indexOf("\n", i);
			else if (src.startsWith("/*", i)) i = src.indexOf("*/", i) === -1 ? src.length : src.indexOf("*/", i) + 2;
			else break;
		}
	};
	const fail = () => {
		throw new Error(`literal no soportado en la posición ${i}`);
	};
	const str = () => {
		const q = src[i++];
		let out = "";
		while (i < src.length && src[i] !== q) {
			if (src[i] === "\\") {
				const n = src[i + 1];
				if (n === "u") {
					out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
					i += 6;
					continue;
				}
				out += { n: "\n", t: "\t", r: "\r" }[n] ?? n;
				i += 2;
				continue;
			}
			out += src[i++];
		}
		if (src[i] !== q) fail();
		i++;
		return out;
	};
	const value = () => {
		ws();
		const c = src[i];
		if (c === "{") return obj();
		if (c === "[") return arr();
		if (c === '"' || c === "'") return str();
		const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i, i + 40));
		if (m) {
			i += m[0].length;
			return Number(m[0]);
		}
		for (const [word, val] of [["true", true], ["false", false], ["null", null], ["undefined", undefined]]) {
			if (src.startsWith(word, i)) {
				i += word.length;
				return val;
			}
		}
		fail();
	};
	const arr = () => {
		i++;
		const out = [];
		for (;;) {
			ws();
			if (src[i] === "]") {
				i++;
				return out;
			}
			out.push(value());
			ws();
			if (src[i] === ",") i++;
			else if (src[i] !== "]") fail();
		}
	};
	const obj = () => {
		i++;
		const out = {};
		for (;;) {
			ws();
			if (src[i] === "}") {
				i++;
				return out;
			}
			let key;
			if (src[i] === '"' || src[i] === "'") key = str();
			else {
				const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 100));
				if (!m) fail();
				key = m[0];
				i += key.length;
			}
			ws();
			if (src[i] !== ":") fail();
			i++;
			out[key] = value();
			ws();
			if (src[i] === ",") i++;
			else if (src[i] !== "}") fail();
		}
	};
	ws();
	if (src[i] !== "{") fail();
	return obj();
}

/** Devuelve los objetos de configuración que apuntan a /api/create-session. */
export function extractButtonConfigs(html) {
	const raw = String(html || "");
	const configs = [];
	// El script aparece tal cual y también escapado dentro de JSON: se escanean ambas formas.
	for (const text of [raw, unescapeHtmlBlocks(raw)]) {
		const assign = /=\s*\{/g;
		let m;
		while ((m = assign.exec(text))) {
			const start = m.index + m[0].length - 1;
			// Mirada rápida: solo intentamos parsear objetos que mencionan la API.
			const peek = text.slice(start, start + 3000);
			if (!peek.includes(API_MARKER)) continue;
			try {
				const obj = parseJsLiteral(text, start);
				if (toText(obj?.apiUrl).includes(API_MARKER)) configs.push(obj);
			} catch {
				// Bloque no parseable en esta forma: se ignora (puede parsearse en la otra).
			}
		}
	}
	return configs;
}

// ---------------------------------------------------------------------------
// Lectura del sitio publicado
// ---------------------------------------------------------------------------

async function fetchText(url) {
	const res = await fetch(url, {
		headers: { "User-Agent": "mp-checkout-price-guard/1.0", Accept: "text/html,application/xml" },
		redirect: "follow",
		cache: "no-store",
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
	return res.text();
}

function locs(xml) {
	return [...String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((x) => x[1].replace(/&amp;/g, "&"));
}

async function collectPageUrls(sitemapUrl) {
	const host = new URL(sitemapUrl).host;
	const sameHost = (u) => {
		try {
			return new URL(u).host === host;
		} catch {
			return false;
		}
	};
	const rootXml = await fetchText(sitemapUrl);
	const entries = locs(rootXml).filter(sameHost);
	const isIndex = /<sitemapindex/i.test(rootXml);
	if (!isIndex) return entries.slice(0, MAX_PAGES);

	const children = entries.slice(0, MAX_SITEMAPS);
	const pages = (await Promise.all(children.map((u) => fetchText(u).then(locs).catch(() => []))))
		.flat()
		.filter(sameHost);
	return [...new Set(pages)].slice(0, MAX_PAGES);
}

async function loadPublished(sitemapUrl) {
	const pageUrls = await collectPageUrls(sitemapUrl);
	const htmls = await Promise.all(pageUrls.map((u) => fetchText(u).catch(() => "")));
	const fingerprints = new Set();
	for (const html of htmls) {
		for (const cfg of extractButtonConfigs(html)) {
			const fp = fingerprint(cfg);
			if (fp) fingerprints.add(fp);
		}
	}
	return { fetchedAt: Date.now(), fingerprints, pages: pageUrls.length };
}

async function getPublished(sitemapUrl, { force = false } = {}) {
	const age = Date.now() - cache.fetchedAt;
	const fresh = cache.fingerprints && age < CACHE_TTL_MS;
	const canForce = age >= MIN_REFRESH_INTERVAL_MS;
	if (fresh && !(force && canForce)) return cache;
	if (!inflight) {
		inflight = loadPublished(sitemapUrl)
			.then((result) => {
				cache = result;
				return result;
			})
			.finally(() => {
				inflight = null;
			});
	}
	return inflight;
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Verifica un payload de create-session contra los botones publicados.
 * @returns {Promise<{mode, allowed, matched, reason, fingerprint, publishedCount, pages}>}
 *   allowed=false solo en modo enforce y con lectura exitosa del sitio sin coincidencia.
 *   Si el sitio no se puede leer, se permite (fail-open) y reason lo indica.
 */
export async function verifyPublishedPrice(payload) {
	const { sitemapUrl, mode } = getGuardConfig();
	const fp = fingerprint(payload);
	const base = { mode, fingerprint: fp, publishedCount: 0, pages: 0 };
	if (mode === "off") return { ...base, allowed: true, matched: null, reason: "guard-off" };
	if (!fp) return { ...base, allowed: mode !== "enforce", matched: false, reason: "invalid-payload" };

	try {
		let published = await getPublished(sitemapUrl);
		if (published.fingerprints.size === 0) {
			// Leímos el sitio pero no encontramos ningún botón: probablemente cambió el
			// formato de Systeme.io. No se bloquean ventas por eso; se registra para revisar.
			published = await getPublished(sitemapUrl, { force: true });
			if (published.fingerprints.size === 0) {
				throw new Error(`no se encontraron botones en ${published.pages} páginas`);
			}
		}
		let matched = published.fingerprints.has(fp);
		if (!matched) {
			// Quizás la clienta acaba de cambiar el precio: se relee el sitio una vez.
			published = await getPublished(sitemapUrl, { force: true });
			matched = published.fingerprints.has(fp);
		}
		return {
			...base,
			publishedCount: published.fingerprints.size,
			pages: published.pages,
			matched,
			allowed: matched || mode !== "enforce",
			reason: matched ? "match" : "no-match",
		};
	} catch (error) {
		return {
			...base,
			matched: null,
			allowed: true,
			reason: `site-unavailable: ${error?.message || String(error)}`,
		};
	}
}

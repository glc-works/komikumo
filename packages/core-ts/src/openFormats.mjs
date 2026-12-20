/**
 * Open-Standard Source Formats & Tier 4 Sandboxed JS Runner for MSync Core.
 *
 * Supports:
 * 1. OPDS 1.2 (Atom XML + OPDS-PSE page streaming) & OPDS 2.0 (Readium JSON)
 * 2. RSS 2.0 & Atom 1.0 Webcomic Feeds (enclosures, Media RSS, inline HTML images)
 * 3. Remote WebDAV Archive Sources (PROPFIND directory browsing + .cbz/.zip extraction)
 * 4. Local/Remote PDF Comic Page Extraction (embedded JPEG/PNG stream reader)
 * 5. Tier 4 Sandboxed JS Plugins (`js_sandbox`, sans-I/O, strict global shadowing & SSRF allowlist)
 */

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
const ARCHIVE_EXT_RE = /\.(cbz|zip)$/i;
const OPDS_PSE_REL = "http://vaemendis.net/opds-pse/ns";
const OPDS_ACQ_PREFIX = "http://opds-spec.org/acquisition";
const OPDS_IMAGE_REL = "http://opds-spec.org/image";
const OPDS_THUMB_REL = "http://opds-spec.org/image/thumbnail";

export const MAX_JS_SANDBOX_SCRIPT_BYTES = 256 * 1024;
export const MAX_ARCHIVE_BYTES = 150 * 1024 * 1024;

export function naturalCompare(a, b) {
  const pa = String(a || "").toLowerCase().match(/(\d+|\D+)/g) || [];
  const pb = String(b || "").toLowerCase().match(/(\d+|\D+)/g) || [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]) ? BigInt(pa[i]) : null;
    const nb = /^\d+$/.test(pb[i]) ? BigInt(pb[i]) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    }
    return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

export function guessImageMime(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".bmp")) return "image/bmp";
  return "image/jpeg";
}

function decodeXmlEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function stripHtml(str) {
  return decodeXmlEntities(String(str || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveTemplateUrl(baseUrl, candidate) {
  const trimmed = String(candidate || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  const hasBraces = trimmed.includes("{") || trimmed.includes("}");
  const escaped = hasBraces ? trimmed.replace(/\{/g, "%7B").replace(/\}/g, "%7D") : trimmed;
  try {
    const resolved = new URL(escaped, baseUrl).toString();
    return hasBraces ? resolved.replace(/%7B/gi, "{").replace(/%7D/gi, "}") : resolved;
  } catch {
    return trimmed;
  }
}

function isPrivateIpLiteral(host) {
  const lower = host.toLowerCase();
  // IPv4 literal
  if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) {
    const parts = lower.split(".").map((n) => Number(n));
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && (b & 0xc0) === 64) return true;
    if (a >= 224) return true;
    return false;
  }
  // IPv6 literal
  if (lower.includes(":")) {
    const clean = lower.replace(/^\[|\]$/g, "");
    if (clean === "::1" || clean === "::") return true;
    if (clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd")) return true;
    if (clean.startsWith("::ffff:")) {
      const mapped = clean.slice("::ffff:".length);
      if (isPrivateIpLiteral(mapped)) return true;
    }
  }
  return false;
}

export function validateSandboxedHttpsUrl(rawUrl, allowedHosts = null) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[\u0000-\u001f\\]/.test(trimmed)) {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`URL scheme must be https: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Embedded credentials in URL are not allowed");
  }
  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isPrivateIpLiteral(host)
  ) {
    throw new Error(`Blocked private/loopback/local host: ${host}`);
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    const ok = allowedHosts.some((p) => {
      const clean = String(p || "").trim().replace(/\.+$/, "").toLowerCase();
      return clean && (host === clean || host.endsWith(`.${clean}`));
    });
    if (!ok) {
      throw new Error(`Host '${host}' is not in allowedHosts`);
    }
  }
  return host;
}

function parseXmlAttrs(attrStr) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr || "")) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function extractTagBlocks(xml, localTag) {
  const blocks = [];
  const re = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localTag}\\b([^>]*)>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localTag}>`,
    "gi",
  );
  let m;
  while ((m = re.exec(xml)) !== null) {
    blocks.push({ attrs: parseXmlAttrs(m[1]), inner: m[2] });
  }
  return blocks;
}

function extractFirstTagText(xml, localTag) {
  const blocks = extractTagBlocks(xml, localTag);
  if (!blocks.length) return null;
  return decodeXmlEntities(blocks[0].inner).trim();
}

function extractSelfOrOpenTags(xml, localTag) {
  const tags = [];
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${localTag}\\b([^>]*?)(?:\\/?)>`, "gi");
  let m;
  while ((m = re.exec(xml)) !== null) {
    tags.push(parseXmlAttrs(m[1]));
  }
  return tags;
}

// ---------------------------------------------------------------------------
// Unified Format Auto-Detector
// ---------------------------------------------------------------------------

export function detectOpenFormat(url, body = "", contentType = "") {
  const text = String(body || "").trimStart();
  const ct = String(contentType || "").toLowerCase();
  const head = text.slice(0, 4096);

  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object") {
        if (obj.payloadJson && obj.signatureHex) return "msync_signed_repo";
        if (obj.kind === "js_sandbox" && obj.manifest && obj.script) return "js_sandbox";
        if (
          obj.metadata &&
          typeof obj.metadata === "object" &&
          (Array.isArray(obj.publications) ||
            Array.isArray(obj.navigation) ||
            Array.isArray(obj.groups) ||
            Array.isArray(obj.readingOrder))
        ) {
          return "opds_2_0";
        }
      }
    } catch {
      // fall through
    }
  }

  if (/<(?:[a-z0-9_-]+:)?multistatus\b/i.test(head)) {
    return "webdav_multistatus";
  }

  if (/<feed\b/i.test(head)) {
    if (
      ct.includes("opds-catalog") ||
      /opds-spec\.org|opds-catalog|opds-pse/i.test(head)
    ) {
      return "opds_1_2";
    }
    return "atom_1_0";
  }

  if (/<rss\b|<rdf:rdf\b/i.test(head)) {
    return "rss_2_0";
  }

  if (/^(webdavs?|davs?):\/\//i.test(String(url || "").trim())) {
    return "webdav_multistatus";
  }

  return "unknown";
}

// ---------------------------------------------------------------------------
// 1. OPDS 1.2 (Atom XML + OPDS-PSE) & OPDS 2.0 (Readium JSON)
// ---------------------------------------------------------------------------

export function parseOpds12Xml(xml, baseUrl) {
  const withoutEntries = String(xml || "").replace(/<entry\b[\s\S]*?<\/entry>/gi, "");
  const title = extractFirstTagText(withoutEntries, "title") || "OPDS Catalog";

  let searchTemplate = null;
  let nextHref = null;
  for (const attrs of extractSelfOrOpenTags(withoutEntries, "link")) {
    const rel = (attrs.rel || "").toLowerCase();
    const href = attrs.href || "";
    if (!href) continue;
    const resolved = resolveTemplateUrl(baseUrl, href);
    if (rel === "next" && !nextHref) nextHref = resolved;
    if (rel === "search" && !searchTemplate && /\{searchterms\}/i.test(resolved)) {
      searchTemplate = resolved;
    }
  }

  const entries = [];
  for (const block of extractTagBlocks(xml, "entry")) {
    const entryTitle = extractFirstTagText(block.inner, "title");
    if (!entryTitle) continue;
    const id = extractFirstTagText(block.inner, "id") || entryTitle;
    const authorBlock = extractTagBlocks(block.inner, "author")[0];
    const author = authorBlock ? extractFirstTagText(authorBlock.inner, "name") : null;
    const rawSummary = extractFirstTagText(block.inner, "summary") || extractFirstTagText(block.inner, "content");
    const summary = rawSummary ? stripHtml(rawSummary) : null;

    let thumb = null;
    let fullImage = null;
    let subsectionHref = null;
    let pseHref = null;
    let pseCount = 0;
    let acquisitionHref = null;
    let acquisitionType = null;

    for (const attrs of extractSelfOrOpenTags(block.inner, "link")) {
      const rel = (attrs.rel || "").toLowerCase();
      const type = (attrs.type || "").toLowerCase();
      const href = attrs.href || "";
      if (!href) continue;
      const resolved = resolveTemplateUrl(baseUrl, href);

      if (rel === OPDS_PSE_REL || rel.includes("opds-pse")) {
        pseHref = resolved;
        const countKey = Object.keys(attrs).find((k) => k === "count" || k.endsWith(":count"));
        pseCount = Math.max(0, parseInt(attrs[countKey] || "0", 10) || 0);
      } else if (rel === OPDS_THUMB_REL) {
        thumb = resolved;
      } else if (rel === OPDS_IMAGE_REL) {
        fullImage = resolved;
      } else if (rel.startsWith(OPDS_ACQ_PREFIX)) {
        const isArchive = type.includes("cbz") || type.includes("zip") || ARCHIVE_EXT_RE.test(resolved);
        if (!acquisitionHref || isArchive) {
          acquisitionHref = resolved;
          acquisitionType = type;
        }
      } else if (type.includes("profile=opds-catalog") || rel === "subsection") {
        if (!subsectionHref) subsectionHref = resolved;
      }
    }

    entries.push({
      id,
      title: entryTitle,
      author,
      summary,
      thumbnailUrl: thumb || fullImage,
      subsectionHref,
      pseHref,
      pseCount,
      acquisitionHref,
      acquisitionType,
      manifestHref: null,
    });
  }

  return { title, searchTemplate, nextHref, entries, readingOrderImageUrls: [] };
}

function localizedText(val) {
  if (typeof val === "string") return val.trim();
  if (val && typeof val === "object") {
    const first = Object.values(val).find((v) => typeof v === "string" && v.trim());
    return first ? first.trim() : "";
  }
  return "";
}

function normalizeRels(rel) {
  if (typeof rel === "string") return [rel.trim().toLowerCase()];
  if (Array.isArray(rel)) return rel.map((r) => String(r || "").trim().toLowerCase()).filter(Boolean);
  return [];
}

function extractOpds2Author(author) {
  if (typeof author === "string") return author.trim() || null;
  if (Array.isArray(author)) {
    const joined = author.map(extractOpds2Author).filter(Boolean).join(", ");
    return joined || null;
  }
  if (author && typeof author === "object") {
    return localizedText(author.name) || null;
  }
  return null;
}

export function parseOpds20Json(raw, baseUrl) {
  const root = typeof raw === "string" ? JSON.parse(raw) : raw;
  const title = localizedText(root?.metadata?.title) || "OPDS Catalog";

  let searchTemplate = null;
  let nextHref = null;
  for (const link of Array.isArray(root?.links) ? root.links : []) {
    if (!link?.href) continue;
    const rels = normalizeRels(link.rel);
    const resolved = resolveTemplateUrl(baseUrl, link.href);
    if (rels.includes("next") && !nextHref) nextHref = resolved;
    if (rels.includes("search") && !searchTemplate) {
      searchTemplate = resolved
        .replace(/\{\?query\}/gi, "?query={searchTerms}")
        .replace(/\{query\}/gi, "{searchTerms}");
    }
  }

  const readingOrderImageUrls = [];
  for (const item of Array.isArray(root?.readingOrder) ? root.readingOrder : []) {
    if (!item?.href) continue;
    const type = String(item.type || "").toLowerCase();
    if (type.startsWith("image/") || IMAGE_EXT_RE.test(item.href)) {
      readingOrderImageUrls.push(resolveTemplateUrl(baseUrl, item.href));
    }
  }

  const entries = [];
  const pushPublication = (pub) => {
    const meta = pub?.metadata;
    if (!meta) return;
    const pubTitle = localizedText(meta.title);
    if (!pubTitle) return;
    const id = String(meta.identifier || pubTitle);
    const author = extractOpds2Author(meta.author);
    const summary = localizedText(meta.description) || null;
    const images = Array.isArray(pub.images) ? pub.images : [];
    const thumb = images[0]?.href ? resolveTemplateUrl(baseUrl, images[0].href) : null;

    let pseHref = null;
    let pseCount = 0;
    let acquisitionHref = null;
    let acquisitionType = null;
    let manifestHref = null;

    for (const l of Array.isArray(pub.links) ? pub.links : []) {
      if (!l?.href) continue;
      const type = String(l.type || "").toLowerCase();
      const rels = normalizeRels(l.rel);
      const resolved = resolveTemplateUrl(baseUrl, l.href);

      if (rels.some((r) => r.includes("opds-pse"))) {
        pseHref = resolved;
        pseCount = Math.max(0, Number(l.properties?.numberOfItems ?? l.numberOfItems ?? 0) || 0);
      } else if (type.includes("divina+json") || type.includes("webpub+json")) {
        manifestHref = resolved;
      } else if (rels.some((r) => r.startsWith(OPDS_ACQ_PREFIX) || r === "acquisition")) {
        const isArchive = type.includes("cbz") || type.includes("zip") || ARCHIVE_EXT_RE.test(resolved);
        if (!acquisitionHref || isArchive) {
          acquisitionHref = resolved;
          acquisitionType = type;
        }
      }
    }

    entries.push({
      id,
      title: pubTitle,
      author,
      summary,
      thumbnailUrl: thumb,
      subsectionHref: null,
      pseHref,
      pseCount,
      acquisitionHref,
      acquisitionType,
      manifestHref,
    });
  };

  for (const p of Array.isArray(root?.publications) ? root.publications : []) pushPublication(p);
  for (const g of Array.isArray(root?.groups) ? root.groups : []) {
    for (const p of Array.isArray(g?.publications) ? g.publications : []) pushPublication(p);
    for (const n of Array.isArray(g?.navigation) ? g.navigation : []) {
      if (n?.href && n?.title) {
        const resolved = resolveTemplateUrl(baseUrl, n.href);
        entries.push({ id: resolved, title: String(n.title), subsectionHref: resolved });
      }
    }
  }
  if (!entries.length) {
    for (const n of Array.isArray(root?.navigation) ? root.navigation : []) {
      if (n?.href && n?.title) {
        const resolved = resolveTemplateUrl(baseUrl, n.href);
        entries.push({ id: resolved, title: String(n.title), subsectionHref: resolved });
      }
    }
  }

  return { title, searchTemplate, nextHref, entries, readingOrderImageUrls };
}

export function parseOpdsFeed(body, baseUrl) {
  const trimmed = String(body || "").trimStart();
  return trimmed.startsWith("{") ? parseOpds20Json(trimmed, baseUrl) : parseOpds12Xml(body, baseUrl);
}

export class OpdsProvider {
  constructor({ feedUrl, authHeader = null, httpFetch = globalThis.fetch?.bind(globalThis) }) {
    this.id = "opds";
    this.feedUrl = String(feedUrl || "").trim();
    this.authHeader = authHeader || null;
    this.httpFetch = httpFetch;
    this.searchTemplate = null;
  }

  _headers() {
    const h = {
      Accept:
        "application/opds+json, application/atom+xml;profile=opds-catalog, application/atom+xml, application/xml, application/json, */*",
    };
    if (this.authHeader) h.Authorization = this.authHeader;
    return h;
  }

  async fetchFeed(url = this.feedUrl) {
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`OPDS feed fetch failed: HTTP ${res.status}`);
    const body = await res.text();
    const parsed = parseOpdsFeed(body, url);
    if (parsed.searchTemplate) this.searchTemplate = parsed.searchTemplate;
    return parsed;
  }

  async search(query = "") {
    const q = String(query || "").trim();
    if (q && this.searchTemplate) {
      const url = this.searchTemplate.replace(/\{searchterms\}/gi, encodeURIComponent(q));
      return this.fetchFeed(url);
    }
    const feed = await this.fetchFeed(this.feedUrl);
    if (!q) return feed;
    const lower = q.toLowerCase();
    return {
      ...feed,
      nextHref: null,
      entries: feed.entries.filter(
        (e) => e.title.toLowerCase().includes(lower) || (e.author || "").toLowerCase().includes(lower),
      ),
    };
  }

  async listPages(entry) {
    if (entry.pseHref && entry.pseCount > 0) {
      const pageUrls = [];
      for (let i = 0; i < entry.pseCount; i++) {
        pageUrls.push(entry.pseHref.replace(/\{pagenumber\}/gi, String(i)));
      }
      return { kind: "urls", pageCount: pageUrls.length, pageUrls };
    }
    if (entry.manifestHref) {
      const manifest = await this.fetchFeed(entry.manifestHref);
      return {
        kind: "urls",
        pageCount: manifest.readingOrderImageUrls.length,
        pageUrls: manifest.readingOrderImageUrls,
      };
    }
    if (entry.acquisitionHref) {
      const res = await this.httpFetch(entry.acquisitionHref, { method: "GET", headers: this._headers() });
      if (!res.ok) throw new Error(`OPDS archive download failed: HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
        throw new Error("OPDS archive exceeds 150 MiB safety limit");
      }
      const pages = await extractZipComicPages(bytes);
      return { kind: "archive_pages", pageCount: pages.length, pages };
    }
    return { kind: "urls", pageCount: 0, pageUrls: [] };
  }
}

// ---------------------------------------------------------------------------
// 2. RSS 2.0 & Atom 1.0 Webcomic Feeds
// ---------------------------------------------------------------------------

function extractImagesFromFeedItem(innerXml, baseUrl) {
  const seen = new Set();
  const urls = [];
  const pushUrl = (raw) => {
    const clean = String(raw || "").trim();
    if (!clean || /^data:/i.test(clean)) return;
    const resolved = resolveTemplateUrl(baseUrl, clean);
    if (/^https?:\/\//i.test(resolved) && !seen.has(resolved)) {
      seen.add(resolved);
      urls.push(resolved);
    }
  };

  for (const attrs of extractSelfOrOpenTags(innerXml, "enclosure")) {
    const type = (attrs.type || "").toLowerCase();
    if (type.startsWith("image/") || IMAGE_EXT_RE.test(attrs.url || "")) {
      pushUrl(attrs.url);
    }
  }
  for (const attrs of extractSelfOrOpenTags(innerXml, "link")) {
    if ((attrs.rel || "").toLowerCase() === "enclosure") {
      const type = (attrs.type || "").toLowerCase();
      if (type.startsWith("image/") || IMAGE_EXT_RE.test(attrs.href || "")) {
        pushUrl(attrs.href);
      }
    }
  }
  const mediaRe = /<media:content\b([^>]*?)(?:\/?)>/gi;
  let mm;
  while ((mm = mediaRe.exec(innerXml)) !== null) {
    const attrs = parseXmlAttrs(mm[1]);
    const medium = (attrs.medium || "").toLowerCase();
    const type = (attrs.type || "").toLowerCase();
    if (medium === "image" || type.startsWith("image/") || IMAGE_EXT_RE.test(attrs.url || "")) {
      pushUrl(attrs.url);
    }
  }

  for (const tag of ["encoded", "content", "description", "summary"]) {
    for (const block of extractTagBlocks(innerXml, tag)) {
      const decoded = decodeXmlEntities(block.inner);
      const imgRe = /<img\b([^>]*?)>/gi;
      let im;
      while ((im = imgRe.exec(decoded)) !== null) {
        const attrs = parseXmlAttrs(im[1]);
        pushUrl(attrs["data-src"] || attrs.src);
      }
    }
  }

  if (!urls.length) {
    const thumbRe = /<media:thumbnail\b([^>]*?)(?:\/?)>/gi;
    let tm;
    while ((tm = thumbRe.exec(innerXml)) !== null) {
      const attrs = parseXmlAttrs(tm[1]);
      pushUrl(attrs.url);
    }
  }

  return urls;
}

export function parseRssOrAtomWebcomic(xml, feedUrl) {
  const channel = extractTagBlocks(xml, "channel")[0];
  if (channel) {
    const headerXml = channel.inner.replace(/<item\b[\s\S]*?<\/item>/gi, "");
    const title = extractFirstTagText(headerXml, "title") || "Webcomic Feed";
    const rawSite = extractFirstTagText(headerXml, "link");
    const siteUrl = rawSite ? resolveTemplateUrl(feedUrl, rawSite) : null;
    const imgBlock = extractTagBlocks(headerXml, "image")[0];
    const iconUrl = imgBlock ? resolveTemplateUrl(siteUrl || feedUrl, extractFirstTagText(imgBlock.inner, "url") || "") : null;

    const episodes = [];
    for (const item of extractTagBlocks(channel.inner, "item")) {
      const epTitle = extractFirstTagText(item.inner, "title") || `Episode ${episodes.length + 1}`;
      const rawLink = extractFirstTagText(item.inner, "link");
      const link = rawLink ? resolveTemplateUrl(siteUrl || feedUrl, rawLink) : null;
      const id = extractFirstTagText(item.inner, "guid") || link || epTitle;
      const author = extractFirstTagText(item.inner, "creator") || extractFirstTagText(item.inner, "author") || null;
      const publishedAt = extractFirstTagText(item.inner, "pubDate") || null;
      const imageUrls = extractImagesFromFeedItem(item.inner, link || siteUrl || feedUrl);
      episodes.push({ id, title: epTitle, link, author, publishedAt, imageUrls });
    }
    return {
      format: "rss_2_0",
      title,
      siteUrl,
      iconUrl: iconUrl || episodes[0]?.imageUrls?.[0] || null,
      episodes,
    };
  }

  const feed = extractTagBlocks(xml, "feed")[0] || { inner: xml };
  const headerXml = feed.inner.replace(/<entry\b[\s\S]*?<\/entry>/gi, "");
  const title = extractFirstTagText(headerXml, "title") || "Webcomic Feed";
  const altLink = extractSelfOrOpenTags(headerXml, "link").find(
    (a) => !a.rel || a.rel.toLowerCase() === "alternate",
  );
  const siteUrl = altLink?.href ? resolveTemplateUrl(feedUrl, altLink.href) : null;
  const rawIcon = extractFirstTagText(headerXml, "icon") || extractFirstTagText(headerXml, "logo");
  const iconUrl = rawIcon ? resolveTemplateUrl(siteUrl || feedUrl, rawIcon) : null;

  const episodes = [];
  for (const entry of extractTagBlocks(feed.inner, "entry")) {
    const epTitle = extractFirstTagText(entry.inner, "title") || `Episode ${episodes.length + 1}`;
    const epLink = extractSelfOrOpenTags(entry.inner, "link").find(
      (a) => !a.rel || a.rel.toLowerCase() === "alternate",
    );
    const link = epLink?.href ? resolveTemplateUrl(siteUrl || feedUrl, epLink.href) : null;
    const id = extractFirstTagText(entry.inner, "id") || link || epTitle;
    const authorBlock = extractTagBlocks(entry.inner, "author")[0];
    const author = authorBlock ? extractFirstTagText(authorBlock.inner, "name") : null;
    const publishedAt = extractFirstTagText(entry.inner, "published") || extractFirstTagText(entry.inner, "updated") || null;
    const imageUrls = extractImagesFromFeedItem(entry.inner, link || siteUrl || feedUrl);
    episodes.push({ id, title: epTitle, link, author, publishedAt, imageUrls });
  }

  return {
    format: "atom_1_0",
    title,
    siteUrl,
    iconUrl: iconUrl || episodes[0]?.imageUrls?.[0] || null,
    episodes,
  };
}

export class RssWebcomicProvider {
  constructor({ feedUrl, httpFetch = globalThis.fetch?.bind(globalThis) }) {
    this.id = "rss_webcomic";
    this.feedUrl = String(feedUrl || "").trim();
    this.httpFetch = httpFetch;
  }

  async getFeed() {
    const res = await this.httpFetch(this.feedUrl, {
      method: "GET",
      headers: { Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" },
    });
    if (!res.ok) throw new Error(`RSS/Atom fetch failed: HTTP ${res.status}`);
    const xml = await res.text();
    return parseRssOrAtomWebcomic(xml, this.feedUrl);
  }

  async listEpisodePages(episodeId) {
    const feed = await this.getFeed();
    const ep = feed.episodes.find((e) => e.id === episodeId);
    if (!ep) return { episodeId, pageUrls: [] };
    if (ep.imageUrls.length > 0) {
      return { episodeId, title: ep.title, pageUrls: ep.imageUrls };
    }
    if (!ep.link) return { episodeId, title: ep.title, pageUrls: [] };
    const res = await this.httpFetch(ep.link, { method: "GET", headers: { Accept: "text/html, */*" } });
    if (!res.ok) return { episodeId, title: ep.title, pageUrls: [] };
    const html = await res.text();
    const seen = new Set();
    const pageUrls = [];
    const imgRe = /<img\b([^>]*?)>/gi;
    let m;
    while ((m = imgRe.exec(html)) !== null) {
      const attrs = parseXmlAttrs(m[1]);
      const raw = attrs["data-src"] || attrs.src || "";
      if (!raw || /^data:/i.test(raw)) continue;
      const resolved = resolveTemplateUrl(ep.link, raw);
      if (/^https?:\/\//i.test(resolved) && !seen.has(resolved)) {
        seen.add(resolved);
        pageUrls.push(resolved);
      }
    }
    return { episodeId, title: ep.title, pageUrls };
  }
}

// ---------------------------------------------------------------------------
// 3. Remote WebDAV Archive Source + Pure-JS ZIP/CBZ Extractor
// ---------------------------------------------------------------------------

function normalizeDavPath(rawPath) {
  let decoded = rawPath || "";
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw
  }
  return decoded.replace(/\/+$/, "") || "/";
}

export function parseWebDavPropfindXml(xml, baseUrl) {
  let basePath = "/";
  try {
    basePath = normalizeDavPath(new URL(baseUrl).pathname);
  } catch {
    basePath = "/";
  }

  const entries = [];
  for (const resp of extractTagBlocks(xml, "response")) {
    const rawHref = extractFirstTagText(resp.inner, "href");
    if (!rawHref) continue;
    const href = resolveTemplateUrl(baseUrl, rawHref);
    let entryPath = "/";
    try {
      entryPath = normalizeDavPath(new URL(href).pathname);
    } catch {
      entryPath = normalizeDavPath(rawHref);
    }
    if (entryPath === basePath) continue;

    const isCollection = /<(?:[a-z0-9_-]+:)?collection\b/i.test(resp.inner);
    const contentLength = Number(extractFirstTagText(resp.inner, "getcontentlength") || 0) || 0;
    const contentType = extractFirstTagText(resp.inner, "getcontenttype") || null;
    const lastModified = extractFirstTagText(resp.inner, "getlastmodified") || null;
    const displayName = extractFirstTagText(resp.inner, "displayname");
    const seg = entryPath.split("/").filter(Boolean).pop() || "";
    const name = displayName || seg;
    if (!name || name.startsWith(".")) continue;

    entries.push({
      href,
      name,
      isCollection,
      isComicArchive: !isCollection && ARCHIVE_EXT_RE.test(name),
      isImage: !isCollection && IMAGE_EXT_RE.test(name),
      contentLength,
      contentType,
      lastModified,
    });
  }

  return entries.sort((a, b) => {
    if (a.isCollection !== b.isCollection) return a.isCollection ? -1 : 1;
    return naturalCompare(a.name, b.name);
  });
}

async function inflateRawBytes(compressed) {
  if (typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(compressed);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }
  // Fallback for older Node without global DecompressionStream
  const zlib = await import("node:zlib");
  return new Uint8Array(zlib.inflateRawSync(compressed));
}

export async function extractZipComicPages(zipBytes) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP/CBZ archive: End of Central Directory not found");
  }

  const cdEntries = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8");

  const records = [];
  for (let i = 0; i < cdEntries; i++) {
    if (cdOffset + 46 > bytes.byteLength || view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (
      !name.endsWith("/") &&
      !name.startsWith("__MACOSX/") &&
      !name.includes("..") &&
      IMAGE_EXT_RE.test(name)
    ) {
      records.push({ name, method, compSize, localHeaderOffset });
    }
  }

  records.sort((a, b) => naturalCompare(a.name, b.name));

  const pages = [];
  for (const rec of records) {
    const lh = rec.localHeaderOffset;
    if (lh + 30 > bytes.byteLength || view.getUint32(lh, true) !== 0x04034b50) continue;
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + rec.compSize);
    let pageBytes;
    if (rec.method === 0) {
      pageBytes = new Uint8Array(slice);
    } else if (rec.method === 8) {
      pageBytes = await inflateRawBytes(slice);
    } else {
      continue;
    }
    pages.push({
      name: rec.name,
      mime: guessImageMime(rec.name),
      bytes: pageBytes,
    });
  }
  return pages;
}

export class WebDavArchiveProvider {
  constructor({ baseUrl, authHeader = null, httpFetch = globalThis.fetch?.bind(globalThis) }) {
    this.id = "webdav_archive";
    const normalized = String(baseUrl || "")
      .trim()
      .replace(/^webdavs:\/\//i, "https://")
      .replace(/^davs:\/\//i, "https://");
    this.baseUrl = normalized.endsWith("/") ? normalized : `${normalized}/`;
    this.authHeader = authHeader || null;
    this.httpFetch = httpFetch;
  }

  _headers(extra = {}) {
    const h = { ...extra };
    if (this.authHeader) h.Authorization = this.authHeader;
    return h;
  }

  async propfind(dirUrl = this.baseUrl) {
    const clean = dirUrl.endsWith("/") ? dirUrl : `${dirUrl}/`;
    const body =
      '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:displayname/><d:getcontentlength/><d:getcontenttype/><d:getlastmodified/></d:prop></d:propfind>';
    const res = await this.httpFetch(clean, {
      method: "PROPFIND",
      headers: this._headers({
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      }),
      body,
    });
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV PROPFIND failed: HTTP ${res.status}`);
    }
    const xml = await res.text();
    return parseWebDavPropfindXml(xml, clean);
  }

  async listSeries() {
    const entries = await this.propfind(this.baseUrl);
    return entries
      .filter((e) => e.isCollection || e.isComicArchive)
      .map((e) => ({
        providerId: this.id,
        id: e.href,
        href: e.href,
        title: e.isCollection ? e.name : e.name.replace(ARCHIVE_EXT_RE, ""),
        isArchive: e.isComicArchive,
      }));
  }

  async listChapters(seriesHref) {
    if (ARCHIVE_EXT_RE.test(seriesHref)) {
      const name = decodeURIComponent(seriesHref.split("/").pop() || "Chapter 1").replace(ARCHIVE_EXT_RE, "");
      return [{ id: seriesHref, href: seriesHref, name, isArchive: true }];
    }
    const entries = await this.propfind(seriesHref);
    const chapters = entries
      .filter((e) => e.isComicArchive)
      .map((e) => ({
        id: e.href,
        href: e.href,
        name: e.name.replace(ARCHIVE_EXT_RE, ""),
        isArchive: true,
      }));
    if (entries.some((e) => e.isImage)) {
      chapters.push({
        id: `images::${seriesHref}`,
        href: seriesHref,
        name: "Loose Images",
        isArchive: false,
      });
    }
    return chapters;
  }

  async listChapterPages(chapter) {
    if (!chapter.isArchive) {
      const entries = await this.propfind(chapter.href);
      const pageUrls = entries.filter((e) => e.isImage).map((e) => e.href);
      return { kind: "urls", pageCount: pageUrls.length, pageUrls };
    }
    const res = await this.httpFetch(chapter.href, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`WebDAV archive fetch failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error("WebDAV archive exceeds 150 MiB safety limit");
    }
    const pages = await extractZipComicPages(bytes);
    return { kind: "archive_pages", pageCount: pages.length, pages };
  }
}

// ---------------------------------------------------------------------------
// 4. Local/Remote PDF Comic Page Extractor (Zero-Dependency JPEG/PNG Stream Scanner)
// ---------------------------------------------------------------------------

/**
 * Extracts embedded JPEG (SOI..EOI) and PNG (89 50 4E 47 .. IEND) comic page streams from a PDF byte buffer.
 * Works natively in Browser, Node, Tauri, and HarmonyOS without external PDF dependencies.
 */
export function extractPdfComicPages(pdfBytes) {
  const bytes = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  if (bytes.byteLength < 8) {
    throw new Error("Invalid PDF file: too short");
  }
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 8));
  if (!header.startsWith("%PDF-")) {
    throw new Error("Invalid PDF header: missing %PDF- signature");
  }

  const text = new TextDecoder("latin1").decode(bytes);
  const pages = [];
  const streamRe = /stream\r?\n/g;
  let match;

  while ((match = streamRe.exec(text)) !== null) {
    const dataStart = match.index + match[0].length;
    const endIdx = text.indexOf("endstream", dataStart);
    if (endIdx < 0) break;
    let dataEnd = endIdx;
    if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0a) dataEnd--;
    if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataEnd--;
    if (dataEnd - dataStart < 16) continue;

    // Check JPEG magic FF D8 FF
    if (bytes[dataStart] === 0xff && bytes[dataStart + 1] === 0xd8 && bytes[dataStart + 2] === 0xff) {
      const slice = new Uint8Array(bytes.subarray(dataStart, dataEnd));
      pages.push({
        index: pages.length,
        name: `page_${String(pages.length + 1).padStart(4, "0")}.jpg`,
        mime: "image/jpeg",
        bytes: slice,
      });
      continue;
    }

    // Check PNG magic 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[dataStart] === 0x89 &&
      bytes[dataStart + 1] === 0x50 &&
      bytes[dataStart + 2] === 0x4e &&
      bytes[dataStart + 3] === 0x47
    ) {
      const slice = new Uint8Array(bytes.subarray(dataStart, dataEnd));
      pages.push({
        index: pages.length,
        name: `page_${String(pages.length + 1).padStart(4, "0")}.png`,
        mime: "image/png",
        bytes: slice,
      });
    }
  }

  return pages;
}

// ---------------------------------------------------------------------------
// 5. Tier 4 Sandboxed JS Plugin Runner (`js_sandbox`)
// ---------------------------------------------------------------------------

export function validateJsSandboxBundle(bundle) {
  if (!bundle || typeof bundle !== "object" || bundle.kind !== "js_sandbox") {
    throw new Error("Bundle kind must be 'js_sandbox'");
  }
  const m = bundle.manifest;
  if (!m || !String(m.pluginId || "").trim() || !String(m.name || "").trim()) {
    throw new Error("Invalid js_sandbox manifest: pluginId and name required");
  }
  if (!Array.isArray(m.allowedHosts) || m.allowedHosts.length === 0) {
    throw new Error("Invalid js_sandbox manifest: allowedHosts required");
  }
  if (m.abiVersion != null && Number(m.abiVersion) !== 1) {
    throw new Error(`Unsupported plugin ABI version ${m.abiVersion}`);
  }
  validateSandboxedHttpsUrl(bundle.baseUrl, m.allowedHosts);
  const script = String(bundle.script || "");
  if (!script.trim()) {
    throw new Error("Sandboxed JS script must be non-empty");
  }
  const byteLen = new TextEncoder().encode(script).byteLength;
  if (byteLen > MAX_JS_SANDBOX_SCRIPT_BYTES) {
    throw new Error(`Sandboxed JS script exceeds ${MAX_JS_SANDBOX_SCRIPT_BYTES / 1024} KiB limit`);
  }
  return true;
}

function invokeSandboxedJs(script, fnName, ctx) {
  const shadowedGlobals = [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "importScripts",
    "require",
    "process",
    "globalThis",
    "window",
    "self",
    "document",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "navigator",
    "Deno",
    "Bun",
  ];
  const body = `
    "use strict";
    var exports = {};
    var module = { exports: exports };
    ${script}
    var __target = (typeof ${fnName} === "function")
      ? ${fnName}
      : (typeof plugin !== "undefined" && plugin && typeof plugin.${fnName} === "function")
        ? plugin.${fnName}
        : (module.exports && typeof module.exports.${fnName} === "function")
          ? module.exports.${fnName}
          : (exports && typeof exports.${fnName} === "function")
            ? exports.${fnName}
            : null;
    if (!__target) {
      throw new Error("Missing sandboxed JS entrypoint: ${fnName}");
    }
    var __out = __target(JSON.parse(__ctxJson));
    return JSON.stringify(__out === undefined ? null : __out);
  `;
  const runner = new Function("__ctxJson", ...shadowedGlobals, body);
  const raw = runner(JSON.stringify(ctx));
  return raw ? JSON.parse(raw) : null;
}

export class JsSandboxPluginRunner {
  static buildRequest(bundle, action, allowNsfw = false) {
    if (bundle?.manifest?.isNsfw && !allowNsfw) {
      throw new Error(`NSFW source '${bundle.manifest.pluginId}' is blocked by active profile policy`);
    }
    validateJsSandboxBundle(bundle);
    const ctx = {
      ...(action || {}),
      baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
      allowNsfw: Boolean(allowNsfw),
    };
    const out = invokeSandboxedJs(bundle.script, "buildRequest", ctx);
    if (!out || typeof out !== "object" || !out.url) {
      throw new Error("Sandboxed JS buildRequest must return an object with 'url'");
    }
    const method = String(out.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") {
      throw new Error(`Unsupported HTTP method '${method}' from JS plugin`);
    }
    const resolvedUrl = resolveTemplateUrl(bundle.baseUrl, out.url);
    validateSandboxedHttpsUrl(resolvedUrl, bundle.manifest.allowedHosts);
    return {
      method,
      url: resolvedUrl,
      headers: { ...(bundle.headers || {}), ...(out.headers || {}) },
      body: out.body != null ? String(out.body) : null,
    };
  }

  static parseSearchResponse(bundle, { body, requestUrl = "", query = "", page = 1, status = 200 }) {
    validateJsSandboxBundle(bundle);
    const out = invokeSandboxedJs(bundle.script, "parseSearch", {
      body: String(body || ""),
      url: requestUrl,
      baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
      query: String(query || ""),
      page: Math.max(1, Number(page) || 1),
      status: Number(status) || 200,
    });
    const rawItems = Array.isArray(out?.items) ? out.items : [];
    const items = [];
    for (const item of rawItems) {
      if (!item?.title) continue;
      const rawUrl = item.url || item.id;
      if (!rawUrl) continue;
      const resolvedUrl = resolveTemplateUrl(bundle.baseUrl, rawUrl);
      if (/^https?:\/\//i.test(resolvedUrl)) {
        try {
          validateSandboxedHttpsUrl(resolvedUrl, bundle.manifest.allowedHosts);
        } catch {
          continue;
        }
      }
      let thumb = null;
      if (item.thumbnailUrl) {
        const candidate = resolveTemplateUrl(bundle.baseUrl, item.thumbnailUrl);
        try {
          validateSandboxedHttpsUrl(candidate, bundle.manifest.allowedHosts);
          thumb = candidate;
        } catch {
          thumb = null;
        }
      }
      items.push({
        id: String(item.id || resolvedUrl),
        url: resolvedUrl,
        title: String(item.title),
        author: item.author ? String(item.author) : null,
        thumbnailUrl: thumb,
        canonicalTags: Array.isArray(item.canonicalTags) ? item.canonicalTags.map(String) : [],
      });
    }
    return { hasNextPage: Boolean(out?.hasNextPage), items };
  }

  static parseChaptersResponse(bundle, { body, requestUrl = "", mangaId = "", status = 200 }) {
    validateJsSandboxBundle(bundle);
    const out = invokeSandboxedJs(bundle.script, "parseChapters", {
      body: String(body || ""),
      url: requestUrl,
      baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
      mangaId: String(mangaId || ""),
      status: Number(status) || 200,
    });
    const arr = Array.isArray(out) ? out : Array.isArray(out?.chapters) ? out.chapters : [];
    const chapters = [];
    for (const ch of arr) {
      if (!ch?.name) continue;
      const rawUrl = ch.url || ch.id;
      if (!rawUrl) continue;
      const resolvedUrl = resolveTemplateUrl(bundle.baseUrl, rawUrl);
      if (/^https?:\/\//i.test(resolvedUrl)) {
        try {
          validateSandboxedHttpsUrl(resolvedUrl, bundle.manifest.allowedHosts);
        } catch {
          continue;
        }
      }
      chapters.push({
        id: String(ch.id || resolvedUrl),
        url: resolvedUrl,
        name: String(ch.name),
        chapterNumber: typeof ch.chapterNumber === "number" ? ch.chapterNumber : null,
        scanlator: ch.scanlator ? String(ch.scanlator) : null,
      });
    }
    return chapters;
  }

  static parsePagesResponse(bundle, { chapterId = "", body, requestUrl = "", status = 200 }) {
    validateJsSandboxBundle(bundle);
    const out = invokeSandboxedJs(bundle.script, "parsePages", {
      body: String(body || ""),
      url: requestUrl,
      baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
      chapterId: String(chapterId || ""),
      status: Number(status) || 200,
    });
    const rawUrls = Array.isArray(out) ? out : Array.isArray(out?.pageUrls) ? out.pageUrls : [];
    const base = /^https:\/\//i.test(requestUrl) ? requestUrl : bundle.baseUrl;
    const pageUrls = [];
    for (const raw of rawUrls) {
      if (!raw) continue;
      const resolved = resolveTemplateUrl(base, raw);
      validateSandboxedHttpsUrl(resolved, bundle.manifest.allowedHosts);
      if (!pageUrls.includes(resolved)) pageUrls.push(resolved);
    }
    return { chapterId: String(chapterId || ""), pageUrls };
  }

  static async executeAction({ bundle, action, allowNsfw = false, httpFetch = globalThis.fetch?.bind(globalThis) }) {
    const reqSpec = JsSandboxPluginRunner.buildRequest(bundle, action, allowNsfw);
    const res = await httpFetch(reqSpec.url, {
      method: reqSpec.method,
      headers: reqSpec.headers,
      ...(reqSpec.body != null ? { body: reqSpec.body } : {}),
    });
    const body = await res.text();
    if (action?.action === "chapters") {
      return {
        chapters: JsSandboxPluginRunner.parseChaptersResponse(bundle, {
          body,
          requestUrl: reqSpec.url,
          mangaId: action.mangaId || "",
          status: res.status,
        }),
      };
    }
    if (action?.action === "pages") {
      return {
        pages: JsSandboxPluginRunner.parsePagesResponse(bundle, {
          chapterId: action.chapterId || "",
          body,
          requestUrl: reqSpec.url,
          status: res.status,
        }),
      };
    }
    return {
      page: JsSandboxPluginRunner.parseSearchResponse(bundle, {
        body,
        requestUrl: reqSpec.url,
        query: action?.query || "",
        page: action?.page || 1,
        status: res.status,
      }),
    };
  }
}

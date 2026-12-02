// doctext — document-to-text core backed by the xberg engine.
//
// One tool turns a local file OR an http(s) URL into text/markdown, regardless of
// datatype (PDF, Office, images, HTML, email, ebooks, …). xberg does format
// detection, reading-order/layout reconstruction, and tables; this layer adds the
// pi-shaped surface: bounded extraction, page selection, output capping, and
// fail-explicit errors.
//
// Deliberate design cuts (keep the parent's context small; fail explicitly):
//   * OCR OFF by default. Tesseract is not a dependency; scanned documents are
//     DETECTED (xberg reports scannedConfidence/scannedPages) and surfaced as a
//     warning + flag rather than silently returning empty text. PI_DOCTEXT_OCR=1
//     opts in for hosts that have Tesseract installed.
//   * No transcription, embeddings, LLM enrichment, or crawl. URL ingestion uses
//     xberg's "document" mode (fetch ONE resource, extract whatever MIME it is),
//     never "crawl". The browser fallback is disabled ("never") so a URL fetch
//     cannot spawn Chromium — HTML is converted from the fetched markup directly.
//   * Bounded everywhere: local file-size cap, output-char cap (head/tail bias so
//     truncation keeps the useful ends), extraction timeout, URL fetch timeout +
//     document-size cap, and xberg securityLimits tightened against archive bombs
//     and deep nesting. The URL fetch knobs live on url.crawl (CrawlConfig) — the
//     url object itself only carries mode/crawl; putting them on url directly is
//     silently dropped by serde. buildConfig is typed against ExtractionConfig so
//     the compiler enforces that nesting.
//   * Local-only schemes: a source must be a filesystem path or http(s). Other
//     URL schemes (anything "scheme://") are rejected; a single-letter drive
//     (C:\…) or a colon in a filename (report:v2.pdf) is a local path, not a URL.
//     xberg's SSRF guard (denyPrivate, pinned explicit) stays on so a URL cannot
//     reach internal hosts even if CRAWLBERG_ALLOW_PRIVATE_NETWORK is set.
//   * Source URLs are redacted (userinfo stripped, query values masked) before
//     being echoed into tool output or errors, so presigned-URL tokens and
//     embedded credentials are not duplicated into the transcript.
//   * HTML is cleaned to body text via xberg's built-in preprocessing: local HTML
//     files use htmlOptions.preprocessing, URL ingestion uses url.crawl.content
//     (the fetched-document route ignores htmlOptions). Both run the Aggressive
//     preset + removeNavigation/removeForms, plus chrome excludeSelectors for
//     div-based sidebars that semantic nav removal misses.
//
// The engine is injected as `ExtractFn` so tests run against a hand-rolled fake —
// no native binding, no network, no real documents. The structural Raw* types
// below are the minimal slice of xberg's output we consume; the extension entry
// adapts the real engine to them, keeping this core decoupled from xberg's types
// (only type-only imports touch xberg here, erased at runtime).

import os from "node:os";
import path from "node:path";
import type { BrowserMode, ExtractionConfig, PreprocessingPreset, UrlExtractionMode } from "@xberg-io/xberg";

/** Output renderings xberg supports; markdown is the default (preserves structure). */
export type OutputFormat = "plain" | "markdown" | "djot" | "html" | "json" | "doctags";

export const ALLOWED_FORMATS: readonly OutputFormat[] = ["plain", "markdown", "djot", "html", "json", "doctags"];

export const DEFAULT_FORMAT: OutputFormat = "markdown";
export const DEFAULT_MAX_CHARS = 50_000;
export const MIN_MAX_CHARS = 1_000;
export const MAX_MAX_CHARS = 1_000_000;
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_MAX_BYTES = 500 * 1024 * 1024; // 500 MiB ceiling for the knob
export const DEFAULT_TIMEOUT_SECS = 120;
export const MAX_TIMEOUT_SECS = 600;
export const DEFAULT_URL_TIMEOUT_MS = 30_000;
export const MAX_URL_TIMEOUT_MS = 120_000;
/** Cap on how many pages a `pages` spec may select (guards against blowups). */
export const MAX_SELECTED_PAGES = 2_000;
/** Largest single span "a-b" we will expand, to bound a malicious range. */
const MAX_RANGE_SPAN = 5_000;

/**
 * Common navigation/chrome selectors stripped from HTML so output centers on body
 * text. Generic semantic elements plus a few MediaWiki ones (Wikipedia is a common
 * target); unmatched selectors are harmless on other sites. xberg's built-in
 * removeNavigation only catches semantic <nav>/<header>/<footer>, so div-based
 * sidebars need these selectors.
 */
const CHROME_SELECTORS = [
  "nav",
  "header",
  "footer",
  "aside",
  ".sidebar",
  ".navigation",
  ".navbox",
  ".catlinks",
  ".toc",
  ".printfooter",
  ".mw-jump-link",
  "#mw-panel",
  ".vector-header",
  "#p-lang-btn",
  "#footer",
];

export interface DoctextRequest {
  /** Local filesystem path or http(s) URL (raw; resolved against deps.cwd). */
  source: string;
  /** Output rendering; defaults to PI_DOCTEXT_FORMAT (markdown). */
  format?: OutputFormat;
  /** Page selection for paginated docs, e.g. "1-5,8". Ignored otherwise. */
  pages?: string;
  /** Override the output character cap for this call (clamped to bounds). */
  maxChars?: number;
}

// --- Minimal structural slice of the engine output (decoupled from xberg) -----

export interface RawPage {
  pageNumber: number;
  content: string;
}
export interface RawFormatMeta {
  pageCount?: number;
  isEncrypted?: boolean;
  scannedConfidence?: number;
  scannedPages?: number[];
}
export interface RawDocument {
  content?: string;
  mimeType?: string;
  extractionMethod?: string;
  metadata?: { format?: RawFormatMeta };
  pages?: RawPage[];
  counts?: { pages?: number };
}
export interface RawError {
  errorType?: string;
  message?: string;
  source?: string;
}
export interface RawOutput {
  results?: RawDocument[];
  errors?: RawError[];
}

/** The engine boundary. `config` is an xberg ExtractionConfig-shaped object. */
export type ExtractFn = (input: { kind: "uri"; uri: string }, config: Record<string, unknown>) => Promise<RawOutput>;

export interface DoctextDeps {
  extract: ExtractFn;
  env: Record<string, string | undefined>;
  /** Session cwd for resolving relative local paths (defaults to process.cwd()). */
  cwd?: string;
  /** Local file size in bytes; injected so tests avoid the filesystem. */
  statSize?: (path: string) => Promise<number>;
}

export interface DoctextResult {
  text: string;
  source: string;
  mimeType?: string;
  format: OutputFormat;
  pageCount?: number;
  /** Pages actually returned when a `pages` selection was applied. */
  pagesReturned?: number[];
  truncated: boolean;
  scanned: boolean;
  encrypted: boolean;
  extractionMethod?: string;
  warnings: string[];
}

export type DoctextErrorKind =
  "invalid-source" | "missing" | "too-large" | "unsupported" | "encrypted" | "network" | "timeout" | "engine";

/** Fail-explicit error carrying a machine-readable kind for the tool layer. */
export class DoctextError extends Error {
  constructor(
    message: string,
    readonly kind: DoctextErrorKind,
  ) {
    super(message);
    this.name = "DoctextError";
  }
}

// --- Pure helpers ------------------------------------------------------------

/** True when the source is an http(s) URL (vs a local path). */
export function isHttpUrl(source: string): boolean {
  return /^https?:\/\//i.test(source.trim());
}

/**
 * True when the source carries a non-http URL scheme ("scheme://"). Requiring the
 * "//" means a Windows drive (C:\…) or a colon-bearing filename (report:v2.pdf)
 * is treated as a local path, not a rejected scheme.
 */
function hasDisallowedScheme(source: string): boolean {
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(source.trim());
  if (!m) return false;
  const scheme = m[1].toLowerCase();
  return scheme !== "http" && scheme !== "https";
}

/** PI_DOCTEXT kill switch (default on), mirroring the superbash/superedit pattern. */
export function parseDoctextEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env["PI_DOCTEXT"]?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "false";
}

/** Expand ~ and resolve a local path against the session cwd (URLs pass through). */
export function resolveSource(source: string, cwd: string): string {
  if (isHttpUrl(source)) return source;
  const expanded = source.startsWith("~") ? path.join(os.homedir(), source.slice(1)) : source;
  return path.resolve(cwd, expanded);
}

/**
 * Redact a source for display: strip URL userinfo and mask query-string values so
 * presigned-URL tokens / embedded credentials are not echoed into the transcript.
 * Local paths pass through unchanged. The full URL is still used for the fetch.
 */
export function redactSource(source: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(source.trim())) return source;
  try {
    const u = new URL(source);
    u.username = "";
    u.password = "";
    for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, "REDACTED");
    return u.toString();
  } catch {
    return source;
  }
}

/** Render the result as a compact header + warnings + the extracted text. */
export function renderResult(r: DoctextResult): string {
  const head: string[] = [];
  head.push(`source: ${r.source}`);
  if (r.mimeType) head.push(`type: ${r.mimeType}`);
  head.push(`format: ${r.format}`);
  if (r.pageCount !== undefined) head.push(`pages: ${r.pageCount}`);
  if (r.pagesReturned) head.push(`selected: ${r.pagesReturned.join(",")}`);
  if (r.extractionMethod) head.push(`method: ${r.extractionMethod}`);
  const flags = [r.scanned ? "scanned" : "", r.encrypted ? "encrypted" : "", r.truncated ? "truncated" : ""]
    .filter(Boolean)
    .join(", ");
  if (flags) head.push(`flags: ${flags}`);
  const lines = [head.join(" | ")];
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  lines.push("", r.text);
  return lines.join("\n");
}

/**
 * Parse a page spec like "1-5,8,12-14" into sorted, unique, 1-based page numbers.
 * Invalid tokens are skipped; ranges are bounded; the result is capped. An empty
 * or wholly-invalid spec yields [] (meaning "no selection").
 */
export function parsePages(spec: string): number[] {
  const out = new Set<number>();
  for (const token of spec.split(",")) {
    const t = token.trim();
    if (!t) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(t);
    if (range) {
      let a = Number(range[1]);
      let b = Number(range[2]);
      if (a < 1 || b < 1) continue;
      if (a > b) [a, b] = [b, a];
      if (b - a + 1 > MAX_RANGE_SPAN) b = a + MAX_RANGE_SPAN - 1;
      for (let p = a; p <= b; p++) {
        out.add(p);
        if (out.size >= MAX_SELECTED_PAGES) return [...out].sort((x, y) => x - y);
      }
      continue;
    }
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      if (n >= 1) out.add(n);
      if (out.size >= MAX_SELECTED_PAGES) break;
    }
  }
  return [...out].sort((x, y) => x - y);
}

function clampInt(raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return def;
  return Math.min(Math.floor(n), max);
}

/** PI_DOCTEXT_FORMAT — invalid values fall back to markdown. */
export function parseFormat(env: Record<string, string | undefined>): OutputFormat {
  const raw = env["PI_DOCTEXT_FORMAT"]?.trim().toLowerCase();
  if (raw && (ALLOWED_FORMATS as readonly string[]).includes(raw)) return raw as OutputFormat;
  return DEFAULT_FORMAT;
}

/** PI_DOCTEXT_MAX_CHARS — output cap, clamped to [MIN_MAX_CHARS, MAX_MAX_CHARS]. */
export function parseMaxChars(env: Record<string, string | undefined>): number {
  return clampInt(env["PI_DOCTEXT_MAX_CHARS"], DEFAULT_MAX_CHARS, MIN_MAX_CHARS, MAX_MAX_CHARS);
}

/** PI_DOCTEXT_MAX_BYTES — local file / URL document size cap. */
export function parseMaxBytes(env: Record<string, string | undefined>): number {
  return clampInt(env["PI_DOCTEXT_MAX_BYTES"], DEFAULT_MAX_BYTES, 1, MAX_MAX_BYTES);
}

/** PI_DOCTEXT_TIMEOUT_SECS — extraction timeout, clamped to [1, MAX_TIMEOUT_SECS]. */
export function parseTimeoutSecs(env: Record<string, string | undefined>): number {
  return clampInt(env["PI_DOCTEXT_TIMEOUT_SECS"], DEFAULT_TIMEOUT_SECS, 1, MAX_TIMEOUT_SECS);
}

/** PI_DOCTEXT_URL_TIMEOUT_MS — URL fetch timeout. */
export function parseUrlTimeoutMs(env: Record<string, string | undefined>): number {
  return clampInt(env["PI_DOCTEXT_URL_TIMEOUT_MS"], DEFAULT_URL_TIMEOUT_MS, 1_000, MAX_URL_TIMEOUT_MS);
}

/** PI_DOCTEXT_OCR — opt-in OCR (requires Tesseract on the host); default off. */
export function parseOcrEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env["PI_DOCTEXT_OCR"]?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * Cap output with head/tail bias: keep the first ~60% and last ~40% of the budget
 * so a truncated document still shows its beginning and end. Returns the (possibly
 * shortened) text and whether truncation occurred.
 */
export function capOutput(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const marker = `\n\n[… ${text.length - maxChars} characters truncated …]\n\n`;
  const budget = Math.max(0, maxChars - marker.length);
  const headLen = Math.floor(budget * 0.6);
  const tailLen = budget - headLen;
  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(text.length - tailLen) : "";
  return { text: head + marker + tail, truncated: true };
}

/**
 * Assemble the xberg ExtractionConfig for a request. OCR is disabled unless opted
 * in; URL ingestion is bounded to a single document with the browser fallback off
 * and SSRF protection on; securityLimits are tightened against archive bombs.
 *
 * Typed against ExtractionConfig so the compiler enforces the url.crawl nesting
 * (the fetch knobs are CrawlConfig fields, not UrlExtractionConfig fields). The
 * enum-valued fields use type-only assertions to avoid importing native enum
 * values at runtime; the raw strings are what xberg's serde accepts.
 */
export function buildConfig(req: DoctextRequest, env: Record<string, string | undefined>): ExtractionConfig {
  const format = req.format ?? parseFormat(env);
  const maxBytes = parseMaxBytes(env);
  const ocr = parseOcrEnabled(env);
  return {
    outputFormat: format,
    useCache: true,
    enableQualityProcessing: true,
    disableOcr: !ocr,
    forceOcr: false,
    extractionTimeoutSecs: parseTimeoutSecs(env),
    maxEmbeddedFileBytes: maxBytes,
    // Per-page array enables page selection; content still holds the full text.
    pages: { extractPages: true, insertPageMarkers: false },
    pdfOptions: { extractTables: true, extractMetadata: true, readingOrder: true, extractImages: false },
    // HTML body-text cleanup for LOCAL html files (the URL route uses url.crawl.content).
    htmlOptions: {
      preprocessing: {
        enabled: true,
        preset: "Aggressive" as PreprocessingPreset,
        removeNavigation: true,
        removeForms: true,
      },
    },
    securityLimits: {
      maxArchiveSize: Math.min(maxBytes * 4, 200 * 1024 * 1024),
      maxCompressionRatio: 100,
      maxFilesInArchive: 1_000,
      maxNestingDepth: 16,
      maxEntityLength: 1024 * 1024,
      maxContentSize: maxBytes,
      maxIterations: 1_000_000,
      maxXmlDepth: 128,
      maxTableCells: 50_000,
      maxPages: 5_000,
    },
    url: {
      mode: "document" as UrlExtractionMode,
      crawl: {
        requestTimeout: parseUrlTimeoutMs(env),
        maxRedirects: 5,
        maxBodySize: maxBytes,
        documentMaxSize: maxBytes,
        downloadAssets: false,
        followDocumentUrls: false,
        browser: { mode: "never" as BrowserMode },
        ssrf: { denyPrivate: true, schemeAllowlist: ["http", "https"] },
        // Pin the deny so CRAWLBERG_ALLOW_PRIVATE_NETWORK cannot silently lift it.
        ssrfDenyPrivateExplicit: true,
        // HTML body-text cleanup for URL ingestion (htmlOptions.preprocessing does
        // not apply to the fetched-document route; this ContentConfig does).
        content: {
          preprocessingPreset: "Aggressive",
          removeNavigation: true,
          removeForms: true,
          excludeSelectors: [...CHROME_SELECTORS],
        },
      },
    },
  };
}

/** Join the requested pages' text; undefined when no per-page data is available. */
function selectPageText(doc: RawDocument, pages: number[]): { text: string; matched: number[] } | undefined {
  if (!doc.pages || doc.pages.length === 0) return undefined;
  const wanted = new Set(pages);
  const matched = doc.pages.filter((p) => wanted.has(p.pageNumber)).sort((a, b) => a.pageNumber - b.pageNumber);
  return { text: matched.map((p) => p.content).join("\n\n"), matched: matched.map((p) => p.pageNumber) };
}

function fullText(doc: RawDocument): string {
  if (doc.content && doc.content.trim().length > 0) return doc.content;
  if (doc.pages && doc.pages.length > 0) {
    return [...doc.pages]
      .sort((a, b) => a.pageNumber - b.pageNumber)
      .map((p) => p.content)
      .join("\n\n");
  }
  return doc.content ?? "";
}

/** Map an engine error item to a fail-explicit DoctextError. */
function errorFromItem(item: RawError): DoctextError {
  const kind = (item.errorType ?? "").toLowerCase();
  const message = item.message ?? "extraction failed";
  if (kind.includes("io") || kind.includes("notfound") || kind.includes("not_found")) {
    return new DoctextError(message, "missing");
  }
  if (kind.includes("timeout") || kind.includes("timedout")) return new DoctextError(message, "timeout");
  if (kind.includes("network") || kind.includes("http") || kind.includes("fetch") || kind.includes("url")) {
    return new DoctextError(message, "network");
  }
  if (kind.includes("encrypt") || kind.includes("password")) return new DoctextError(message, "encrypted");
  if (kind.includes("unsupported") || kind.includes("format") || kind.includes("mime")) {
    return new DoctextError(message, "unsupported");
  }
  return new DoctextError(message, "engine");
}

/** Resolve the effective output cap: a per-call maxChars is clamped, not discarded. */
function effectiveMaxChars(req: DoctextRequest, env: Record<string, string | undefined>): number {
  if (req.maxChars !== undefined && Number.isFinite(req.maxChars)) {
    return Math.min(Math.max(Math.floor(req.maxChars), MIN_MAX_CHARS), MAX_MAX_CHARS);
  }
  return parseMaxChars(env);
}

/**
 * Turn a raw engine output into the pi-shaped result: pick the first document,
 * detect scanned/encrypted, apply page selection, cap output, collect warnings.
 * Throws DoctextError when there is no usable document.
 */
export function summarizeResult(
  req: DoctextRequest,
  raw: RawOutput,
  env: Record<string, string | undefined>,
): DoctextResult {
  const doc = raw.results?.[0];
  if (!doc) {
    const item = raw.errors?.[0];
    if (item) throw errorFromItem(item);
    throw new DoctextError("no document was extracted from the source", "unsupported");
  }

  const fmt = doc.metadata?.format;
  const encrypted = fmt?.isEncrypted === true;
  const scanned = (fmt?.scannedConfidence ?? 0) >= 0.5 || (fmt?.scannedPages?.length ?? 0) > 0;
  const warnings: string[] = [];
  const pageCount = doc.counts?.pages ?? fmt?.pageCount ?? doc.pages?.length;

  const selected = req.pages ? parsePages(req.pages) : [];
  let text: string;
  let pagesReturned: number[] | undefined;
  if (selected.length > 0) {
    const sel = selectPageText(doc, selected);
    if (sel === undefined) {
      text = fullText(doc);
      warnings.push("page selection ignored: document is not paginated");
    } else if (sel.matched.length === 0) {
      // Selection matched no page — fail explicit rather than return an empty body.
      text = fullText(doc);
      warnings.push(
        `page selection "${req.pages}" matched no pages${pageCount !== undefined ? ` in this ${pageCount}-page document` : ""}; returning full text`,
      );
    } else {
      text = sel.text;
      pagesReturned = sel.matched;
    }
  } else {
    text = fullText(doc);
  }

  if (encrypted) {
    if (text.trim().length === 0) {
      throw new DoctextError("document is encrypted and no text could be extracted (password-protected)", "encrypted");
    }
    warnings.push("document is encrypted; extracted the accessible text layer");
  }
  if (scanned) {
    warnings.push(
      "no text layer detected (scanned document); OCR is disabled — set PI_DOCTEXT_OCR=1 on a host with Tesseract to extract scanned text",
    );
  }
  if (text.trim().length === 0 && !scanned && !encrypted) {
    warnings.push("no text content was extracted from the document");
  }

  const format = req.format ?? parseFormat(env);
  const maxChars = effectiveMaxChars(req, env);
  const capped = capOutput(text, maxChars);
  if (capped.truncated) {
    warnings.push(`output truncated to ${maxChars} characters; narrow with pages or raise maxChars`);
  }

  return {
    text: capped.text,
    source: req.source,
    mimeType: doc.mimeType,
    format,
    pageCount,
    pagesReturned,
    truncated: capped.truncated,
    scanned,
    encrypted,
    extractionMethod: doc.extractionMethod,
    warnings,
  };
}

/** Map a stat failure to an actionable kind: ENOENT/ENOTDIR are "missing", others "engine". */
function statError(source: string, e: unknown): DoctextError {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new DoctextError(`file not found: ${source}`, "missing");
  }
  const message = e instanceof Error ? e.message : String(e);
  return new DoctextError(`cannot read ${source}: ${message}`, "engine");
}

/**
 * Extract text from a local path or http(s) URL. Validates the raw source scheme
 * BEFORE resolving, bounds local file size, calls the injected engine, and
 * summarizes. All failures surface as DoctextError with an actionable kind.
 */
export async function extractDocument(req: DoctextRequest, deps: DoctextDeps): Promise<DoctextResult> {
  const raw = req.source?.trim();
  if (!raw) throw new DoctextError("source is required (a local path or http(s) URL)", "invalid-source");
  if (hasDisallowedScheme(raw)) {
    throw new DoctextError(
      `unsupported URL scheme in "${redactSource(raw)}"; only local paths and http(s) are allowed`,
      "invalid-source",
    );
  }

  const url = isHttpUrl(raw);
  const source = url ? raw : resolveSource(raw, deps.cwd ?? process.cwd());
  const display = redactSource(source);

  if (!url && deps.statSize) {
    let size: number;
    try {
      size = await deps.statSize(source);
    } catch (e) {
      throw statError(display, e);
    }
    const maxBytes = parseMaxBytes(deps.env);
    if (size > maxBytes) {
      throw new DoctextError(
        `file is ${size} bytes, over the ${maxBytes}-byte cap (PI_DOCTEXT_MAX_BYTES)`,
        "too-large",
      );
    }
  }

  const config = buildConfig({ ...req, source }, deps.env);
  let rawOut: RawOutput;
  try {
    rawOut = await deps.extract({ kind: "uri", uri: source }, config as unknown as Record<string, unknown>);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/timed?\s*out|timeout/i.test(message)) throw new DoctextError(message, "timeout");
    if (url) throw new DoctextError(`failed to fetch ${display}: ${message}`, "network");
    if (/no such file|not found|os error 2/i.test(message)) {
      throw new DoctextError(`file not found: ${display}`, "missing");
    }
    throw new DoctextError(message, "engine");
  }

  return summarizeResult({ ...req, source: display }, rawOut, deps.env);
}

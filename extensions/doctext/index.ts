/**
 * doctext — registers the `doctext` tool from lib/doctext.ts: turn a local file
 * OR an http(s) URL into text/markdown regardless of datatype, backed by the
 * xberg native engine (NAPI-RS, Node 22+). See lib/doctext.ts for the design
 * cuts (OCR off by default, no crawl/browser, bounded extraction, fail-explicit).
 *
 * This entry is the only place that touches the real engine and filesystem; the
 * pure core stays decoupled and testable. The engine adapter maps xberg's rich
 * ExtractionResult down to the minimal Raw* slice the core consumes. The native
 * binding is lazy-loaded on first call (the superedit-syntax/embed-worker pattern)
 * so registration never touches it: PI_DOCTEXT=0 keeps the extension out entirely,
 * and a missing/incompatible prebuild surfaces as a per-call engine error rather
 * than an extension-load failure.
 *
 * PI_DOCTEXT=0|false disables registration (kill switch, read at load). The
 * extraction knobs (format, caps, timeouts, OCR) are read per call so they apply
 * without a reload.
 */

import { stat } from "node:fs/promises";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtractionConfig, ExtractionResult } from "@xberg-io/xberg";
import { DoctextError, extractDocument, ALLOWED_FORMATS, parseDoctextEnabled, renderResult } from "../../lib/doctext";
import type { ExtractFn, RawFormatMeta, RawOutput } from "../../lib/doctext";

export * from "../../lib/doctext";

/** Adapt xberg's ExtractionResult to the core's minimal structural slice. */
function toRawOutput(out: ExtractionResult): RawOutput {
  return {
    results: out.results?.map((r) => {
      const fmt = r.metadata?.format as unknown as RawFormatMeta | undefined;
      return {
        content: r.content,
        mimeType: r.mimeType,
        extractionMethod: r.extractionMethod,
        metadata: fmt
          ? {
              format: {
                pageCount: fmt.pageCount,
                isEncrypted: fmt.isEncrypted,
                scannedConfidence: fmt.scannedConfidence,
                scannedPages: fmt.scannedPages ? [...fmt.scannedPages] : undefined,
              },
            }
          : undefined,
        pages: r.pages?.map((p) => ({ pageNumber: p.pageNumber, content: p.content })),
        counts: r.counts ? { pages: r.counts.pages } : undefined,
      };
    }),
    errors: out.errors?.map((e) => ({ errorType: e.errorType, message: e.message, source: e.source })),
  };
}

/** Cached lazy load of the native binding so registration never touches it. */
let xbergModule: Promise<typeof import("@xberg-io/xberg")> | undefined;
function loadXberg(): Promise<typeof import("@xberg-io/xberg")> {
  return (xbergModule ??= import("@xberg-io/xberg"));
}

/** The real engine boundary: xberg extract over a URI, mapped to the core slice. */
const engineExtract: ExtractFn = async (input, config) => {
  let xberg: typeof import("@xberg-io/xberg");
  try {
    xberg = await loadXberg();
  } catch (e) {
    xbergModule = undefined; // don't poison the session on a transient load failure
    const message = e instanceof Error ? e.message : String(e);
    throw new DoctextError(
      `xberg engine unavailable (Node 22+ and a platform prebuild required): ${message}`,
      "engine",
    );
  }
  const out = await xberg.extract({ kind: xberg.ExtractInputKind.Uri, uri: input.uri }, config as ExtractionConfig);
  return toRawOutput(out);
};

export default function (pi: ExtensionAPI) {
  if (!parseDoctextEnabled(process.env)) return;
  pi.registerTool({
    name: "doctext",
    label: "doctext",
    description:
      "Extract text from a document — a local file path OR an http(s) URL — regardless of datatype (PDF, Word/Excel/PowerPoint, images, HTML, email, ebooks, notebooks, archives, and more). Returns clean text or Markdown with document structure (headings, tables, reading order) preserved, plus metadata (MIME type, page count) and explicit scanned/encrypted/truncated flags. Use it to read documents you cannot parse as plain text. format defaults to markdown; pass format:'plain' for raw text. pages (e.g. '1-5,8') selects pages of a paginated document. Output is capped (head/tail preserved); narrow with pages or raise maxChars for long documents. Scanned documents are detected and reported (OCR is off by default). Local paths resolve against the session cwd; ~ expands to home.",
    promptSnippet:
      "doctext — extract text/markdown from a local document or http(s) URL of any datatype (PDF, Office, images, HTML, email, ebooks); page selection, bounded output, scanned/encrypted detection",
    parameters: Type.Object({
      source: Type.String({
        description: "Local file path (relative to session cwd, ~ allowed) or http(s) URL to extract text from.",
      }),
      format: Type.Optional(
        Type.Union(
          ALLOWED_FORMATS.map((f) => Type.Literal(f)),
          {
            description:
              "Output rendering: markdown (default, preserves structure) or plain, djot, html, json, doctags.",
          },
        ),
      ),
      pages: Type.Optional(
        Type.String({
          description: "Page selection for paginated documents, e.g. '1-5,8'. Ignored for non-paginated sources.",
        }),
      ),
      maxChars: Type.Optional(
        Type.Number({ description: "Override the output character cap for this call (default 50000)." }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      try {
        const result = await extractDocument(
          { source: params.source ?? "", format: params.format, pages: params.pages, maxChars: params.maxChars },
          {
            extract: engineExtract,
            env: process.env,
            cwd,
            statSize: async (p) => (await stat(p)).size,
          },
        );
        return {
          content: [{ type: "text" as const, text: renderResult(result) }],
          details: {
            mimeType: result.mimeType,
            format: result.format,
            pageCount: result.pageCount,
            truncated: result.truncated,
            scanned: result.scanned,
            encrypted: result.encrypted,
          },
        };
      } catch (e) {
        const kind = e instanceof DoctextError ? e.kind : "engine";
        const message = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text" as const, text: `doctext: ${message}` }],
          details: { error: kind },
          isError: true,
        };
      }
    },
  });
}

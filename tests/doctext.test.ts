import { describe, expect, it } from "vitest";
import {
  buildConfig,
  capOutput,
  DEFAULT_FORMAT,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_CHARS,
  DEFAULT_TIMEOUT_SECS,
  DEFAULT_URL_TIMEOUT_MS,
  DoctextError,
  extractDocument,
  isHttpUrl,
  MAX_MAX_CHARS,
  MIN_MAX_CHARS,
  parseDoctextEnabled,
  parseFormat,
  parseMaxBytes,
  parseMaxChars,
  parseOcrEnabled,
  parsePages,
  parseTimeoutSecs,
  parseUrlTimeoutMs,
  redactSource,
  renderResult,
  resolveSource,
  summarizeResult,
} from "../lib/doctext";
import type { DoctextDeps, ExtractFn, RawOutput } from "../lib/doctext";

const ENV: Record<string, string | undefined> = {};

/** A fake engine returning a canned RawOutput; records the config it received. */
function fakeExtract(raw: RawOutput): { fn: ExtractFn; configs: Record<string, unknown>[] } {
  const configs: Record<string, unknown>[] = [];
  const fn: ExtractFn = async (_input, config) => {
    configs.push(config);
    return raw;
  };
  return { fn, configs };
}

function deps(fn: ExtractFn, extra: Partial<DoctextDeps> = {}): DoctextDeps {
  return { extract: fn, env: ENV, ...extra };
}

const pdfDoc = {
  content: "# Title\n\nBody text.",
  mimeType: "application/pdf",
  extractionMethod: "native",
  metadata: { format: { pageCount: 3, isEncrypted: false, scannedConfidence: 0 } },
  counts: { pages: 3 },
};

describe("isHttpUrl", () => {
  it("recognizes http and https, case-insensitively", () => {
    expect(isHttpUrl("http://x.com/a.pdf")).toBe(true);
    expect(isHttpUrl("HTTPS://x.com")).toBe(true);
    expect(isHttpUrl("  https://x.com  ")).toBe(true);
  });
  it("treats paths and other schemes as non-http", () => {
    expect(isHttpUrl("/tmp/a.pdf")).toBe(false);
    expect(isHttpUrl("./a.pdf")).toBe(false);
    expect(isHttpUrl("ftp://x.com/a")).toBe(false);
  });
});

describe("parsePages", () => {
  it("expands ranges and singles, sorted and unique", () => {
    expect(parsePages("1-5,8")).toEqual([1, 2, 3, 4, 5, 8]);
    expect(parsePages("3,1,2,1")).toEqual([1, 2, 3]);
  });
  it("normalizes reversed ranges", () => {
    expect(parsePages("5-3")).toEqual([3, 4, 5]);
  });
  it("skips invalid tokens and zero/negative pages", () => {
    expect(parsePages("1,abc,-2,0, ,3")).toEqual([1, 3]);
    expect(parsePages("")).toEqual([]);
    expect(parsePages("abc")).toEqual([]);
  });
  it("caps the number of selected pages", () => {
    expect(parsePages("1-99999").length).toBeLessThanOrEqual(2000);
  });
});

describe("env parse helpers", () => {
  it("parseFormat defaults to markdown and rejects unknown values", () => {
    expect(parseFormat({})).toBe(DEFAULT_FORMAT);
    expect(parseFormat({ PI_DOCTEXT_FORMAT: "plain" })).toBe("plain");
    expect(parseFormat({ PI_DOCTEXT_FORMAT: "MARKDOWN" })).toBe("markdown");
    expect(parseFormat({ PI_DOCTEXT_FORMAT: "bogus" })).toBe(DEFAULT_FORMAT);
  });
  it("parseMaxChars clamps and falls back on invalid input", () => {
    expect(parseMaxChars({})).toBe(DEFAULT_MAX_CHARS);
    expect(parseMaxChars({ PI_DOCTEXT_MAX_CHARS: "5" })).toBe(DEFAULT_MAX_CHARS); // below min
    expect(parseMaxChars({ PI_DOCTEXT_MAX_CHARS: "99999999" })).toBe(MAX_MAX_CHARS);
    expect(parseMaxChars({ PI_DOCTEXT_MAX_CHARS: "nope" })).toBe(DEFAULT_MAX_CHARS);
    expect(parseMaxChars({ PI_DOCTEXT_MAX_CHARS: "20000" })).toBe(20000);
  });
  it("parseMaxBytes / timeouts use documented defaults", () => {
    expect(parseMaxBytes({})).toBe(DEFAULT_MAX_BYTES);
    expect(parseTimeoutSecs({})).toBe(DEFAULT_TIMEOUT_SECS);
    expect(parseTimeoutSecs({ PI_DOCTEXT_TIMEOUT_SECS: "9999" })).toBe(600);
    expect(parseUrlTimeoutMs({})).toBe(DEFAULT_URL_TIMEOUT_MS);
  });
  it("parseOcrEnabled is off by default and opt-in via 1/true, tolerating padding", () => {
    expect(parseOcrEnabled({})).toBe(false);
    expect(parseOcrEnabled({ PI_DOCTEXT_OCR: "1" })).toBe(true);
    expect(parseOcrEnabled({ PI_DOCTEXT_OCR: " true " })).toBe(true);
    expect(parseOcrEnabled({ PI_DOCTEXT_OCR: "0" })).toBe(false);
  });
  it("parseDoctextEnabled is on by default, off via 0/false, tolerating padding", () => {
    expect(parseDoctextEnabled({})).toBe(true);
    expect(parseDoctextEnabled({ PI_DOCTEXT: "0" })).toBe(false);
    expect(parseDoctextEnabled({ PI_DOCTEXT: " false " })).toBe(false);
    expect(parseDoctextEnabled({ PI_DOCTEXT: " 0 " })).toBe(false);
  });
});

describe("capOutput", () => {
  it("leaves short text unchanged", () => {
    expect(capOutput("hello", 100)).toEqual({ text: "hello", truncated: false });
  });
  it("keeps head and tail with a truncation marker when over budget", () => {
    const text = "A".repeat(500) + "Z".repeat(500);
    const { text: out, truncated } = capOutput(text, 200);
    expect(truncated).toBe(true);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.startsWith("A")).toBe(true);
    expect(out.endsWith("Z")).toBe(true);
    expect(out).toContain("truncated");
  });
});

describe("buildConfig", () => {
  it("disables OCR by default and enables it when opted in", () => {
    expect(buildConfig({ source: "a.pdf" }, {}).disableOcr).toBe(true);
    expect(buildConfig({ source: "a.pdf" }, { PI_DOCTEXT_OCR: "1" }).disableOcr).toBe(false);
  });
  it("uses markdown by default and honors the request format", () => {
    expect(buildConfig({ source: "a.pdf" }, {}).outputFormat).toBe("markdown");
    expect(buildConfig({ source: "a.pdf", format: "plain" }, {}).outputFormat).toBe("plain");
  });
  it("nests URL fetch bounds on url.crawl (CrawlConfig), not url", () => {
    const url = buildConfig({ source: "https://x/a.pdf" }, {}).url as Record<string, unknown>;
    expect(url.mode).toBe("document");
    const crawl = url.crawl as Record<string, unknown>;
    expect(crawl.requestTimeout).toBe(DEFAULT_URL_TIMEOUT_MS);
    expect(crawl.documentMaxSize).toBe(DEFAULT_MAX_BYTES);
    expect(crawl.downloadAssets).toBe(false);
    expect(crawl.followDocumentUrls).toBe(false);
    expect((crawl.browser as Record<string, unknown>).mode).toBe("never");
    expect((crawl.ssrf as Record<string, unknown>).denyPrivate).toBe(true);
    expect(crawl.ssrfDenyPrivateExplicit).toBe(true);
    // The knobs must NOT sit on url directly (serde would drop them).
    expect(url.requestTimeout).toBeUndefined();
    expect(url.ssrf).toBeUndefined();
  });
  it("tightens security limits and enables per-page extraction", () => {
    const cfg = buildConfig({ source: "a.pdf" }, {});
    expect((cfg.pages as Record<string, unknown>).extractPages).toBe(true);
    expect((cfg.securityLimits as Record<string, unknown>).maxNestingDepth).toBe(16);
  });
  it("enables HTML body-text cleanup on both the local and URL routes", () => {
    const cfg = buildConfig({ source: "https://x/a.html" }, {});
    const hp = (cfg.htmlOptions as Record<string, unknown>).preprocessing as Record<string, unknown>;
    expect(hp.enabled).toBe(true);
    expect(hp.removeNavigation).toBe(true);
    const crawl = (cfg.url as Record<string, unknown>).crawl as Record<string, unknown>;
    const content = crawl.content as Record<string, unknown>;
    expect(content.preprocessingPreset).toBe("Aggressive");
    expect(content.removeNavigation).toBe(true);
    expect(content.excludeSelectors as string[]).toContain("nav");
  });
});

describe("summarizeResult", () => {
  it("returns text, mime, page count and format for a normal document", () => {
    const r = summarizeResult({ source: "a.pdf" }, { results: [pdfDoc] }, ENV);
    expect(r.text).toContain("Body text.");
    expect(r.mimeType).toBe("application/pdf");
    expect(r.pageCount).toBe(3);
    expect(r.format).toBe("markdown");
    expect(r.scanned).toBe(false);
    expect(r.truncated).toBe(false);
  });
  it("detects scanned documents and warns", () => {
    const doc = { ...pdfDoc, metadata: { format: { scannedConfidence: 0.9, scannedPages: [1] } } };
    const r = summarizeResult({ source: "a.pdf" }, { results: [doc] }, ENV);
    expect(r.scanned).toBe(true);
    expect(r.warnings.join(" ")).toContain("scanned");
  });
  it("warns on encrypted documents that still yield text", () => {
    const doc = { ...pdfDoc, metadata: { format: { isEncrypted: true } } };
    const r = summarizeResult({ source: "a.pdf" }, { results: [doc] }, ENV);
    expect(r.encrypted).toBe(true);
    expect(r.warnings.join(" ")).toContain("encrypted");
  });
  it("throws on encrypted documents with no extractable text", () => {
    const doc = { content: "", metadata: { format: { isEncrypted: true } } };
    expect(() => summarizeResult({ source: "a.pdf" }, { results: [doc] }, ENV)).toThrowError(/encrypted/);
  });
  it("selects requested pages from the per-page array", () => {
    const doc = {
      ...pdfDoc,
      content: "",
      pages: [
        { pageNumber: 1, content: "p1" },
        { pageNumber: 2, content: "p2" },
        { pageNumber: 3, content: "p3" },
      ],
    };
    const r = summarizeResult({ source: "a.pdf", pages: "1,3" }, { results: [doc] }, ENV);
    expect(r.text).toBe("p1\n\np3");
    expect(r.pagesReturned).toEqual([1, 3]);
  });
  it("reports only the pages actually matched by a selection", () => {
    const doc = {
      ...pdfDoc,
      content: "",
      pages: [
        { pageNumber: 1, content: "p1" },
        { pageNumber: 2, content: "p2" },
      ],
    };
    const r = summarizeResult({ source: "a.pdf", pages: "1,99" }, { results: [doc] }, ENV);
    expect(r.text).toBe("p1");
    expect(r.pagesReturned).toEqual([1]);
  });
  it("warns and falls back to full text when the selection matches no page", () => {
    const doc = {
      ...pdfDoc,
      pages: [
        { pageNumber: 1, content: "p1" },
        { pageNumber: 2, content: "p2" },
      ],
    };
    const r = summarizeResult({ source: "a.pdf", pages: "99" }, { results: [doc] }, ENV);
    expect(r.text).toContain("Body text."); // full text, not empty
    expect(r.pagesReturned).toBeUndefined();
    expect(r.warnings.join(" ")).toContain("matched no pages");
  });
  it("ignores page selection for non-paginated documents and warns", () => {
    const doc = { content: "flat text", mimeType: "text/html" };
    const r = summarizeResult({ source: "a.html", pages: "1-3" }, { results: [doc] }, ENV);
    expect(r.text).toBe("flat text");
    expect(r.warnings.join(" ")).toContain("not paginated");
  });
  it("flags truncation when output exceeds the cap", () => {
    const over = summarizeResult(
      { source: "a.pdf" },
      { results: [{ content: "x".repeat(5000) }] },
      {
        PI_DOCTEXT_MAX_CHARS: "1000",
      },
    );
    expect(over.truncated).toBe(true);
    expect(over.warnings.join(" ")).toContain("truncated");
  });
  it("clamps a per-call maxChars below the minimum instead of discarding it", () => {
    const r = summarizeResult({ source: "a.pdf", maxChars: 500 }, { results: [{ content: "x".repeat(5000) }] }, ENV);
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(MIN_MAX_CHARS);
  });
  it("warns when a document extracts to empty text", () => {
    const r = summarizeResult({ source: "a.pdf" }, { results: [{ content: "" }] }, ENV);
    expect(r.warnings.join(" ")).toContain("no text content");
  });
  it("maps engine errors to a fail-explicit kind when no document is returned", () => {
    expect(() =>
      summarizeResult({ source: "a.pdf" }, { errors: [{ errorType: "io_error", message: "missing" }] }, ENV),
    ).toThrowError(DoctextError);
    expect(() => summarizeResult({ source: "a.pdf" }, {}, ENV)).toThrowError(/no document/);
  });
});

describe("extractDocument", () => {
  it("rejects an empty source", async () => {
    const { fn } = fakeExtract({ results: [pdfDoc] });
    await expect(extractDocument({ source: "  " }, deps(fn))).rejects.toMatchObject({ kind: "invalid-source" });
  });
  it("rejects non-http URL schemes before resolving", async () => {
    const { fn } = fakeExtract({ results: [pdfDoc] });
    await expect(extractDocument({ source: "ftp://x/a" }, deps(fn))).rejects.toMatchObject({ kind: "invalid-source" });
    await expect(extractDocument({ source: "file:///etc/hosts" }, deps(fn))).rejects.toMatchObject({
      kind: "invalid-source",
    });
  });
  it("accepts a Windows drive-letter path as local", async () => {
    const { fn, configs } = fakeExtract({ results: [pdfDoc] });
    const r = await extractDocument({ source: "C:\\docs\\a.pdf" }, deps(fn, { statSize: async () => 10 }));
    expect(r.text).toContain("Body text.");
    expect(configs).toHaveLength(1);
  });
  it("accepts a colon-bearing local filename", async () => {
    const { fn } = fakeExtract({ results: [pdfDoc] });
    const r = await extractDocument({ source: "report:v2.pdf" }, deps(fn, { statSize: async () => 10 }));
    expect(r.text).toContain("Body text.");
  });
  it("rejects local files over the size cap before calling the engine", async () => {
    const { fn, configs } = fakeExtract({ results: [pdfDoc] });
    await expect(
      extractDocument({ source: "/big.pdf" }, deps(fn, { statSize: async () => DEFAULT_MAX_BYTES + 1 })),
    ).rejects.toMatchObject({ kind: "too-large" });
    expect(configs).toHaveLength(0);
  });
  it("reports missing files when stat fails with ENOENT", async () => {
    const { fn } = fakeExtract({ results: [pdfDoc] });
    await expect(
      extractDocument(
        { source: "/nope.pdf" },
        deps(fn, {
          statSize: async () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        }),
      ),
    ).rejects.toMatchObject({ kind: "missing" });
  });
  it("reports a permission error as engine, not missing", async () => {
    const { fn } = fakeExtract({ results: [pdfDoc] });
    await expect(
      extractDocument(
        { source: "/locked.pdf" },
        deps(fn, {
          statSize: async () => {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          },
        }),
      ),
    ).rejects.toMatchObject({ kind: "engine" });
  });
  it("maps a native 'no such file' engine error to missing", async () => {
    const fn: ExtractFn = async () => {
      throw new Error("IO error: No such file or directory (os error 2)");
    };
    await expect(extractDocument({ source: "/nope.pdf" }, deps(fn))).rejects.toMatchObject({ kind: "missing" });
  });
  it("maps URL fetch failures to network", async () => {
    const fn: ExtractFn = async () => {
      throw new Error("connection refused");
    };
    await expect(extractDocument({ source: "https://x/a.pdf" }, deps(fn))).rejects.toMatchObject({ kind: "network" });
  });
  it("classifies a URL 'not found' error as network, not a missing local file", async () => {
    const fn: ExtractFn = async () => {
      throw new Error("HTTP 404 not found");
    };
    await expect(extractDocument({ source: "https://x/a.pdf" }, deps(fn))).rejects.toMatchObject({ kind: "network" });
  });
  it("maps timeouts to timeout", async () => {
    const fn: ExtractFn = async () => {
      throw new Error("extraction timed out");
    };
    await expect(extractDocument({ source: "/a.pdf" }, deps(fn))).rejects.toMatchObject({ kind: "timeout" });
  });
  it("does not stat URLs", async () => {
    const { fn } = fakeExtract({ results: [pdfDoc] });
    let statCalls = 0;
    const r = await extractDocument(
      { source: "https://x/a.pdf" },
      deps(fn, {
        statSize: async () => {
          statCalls++;
          return 1;
        },
      }),
    );
    expect(r.text).toContain("Body text.");
    expect(statCalls).toBe(0);
  });
  it("resolves a relative source against deps.cwd before calling the engine", async () => {
    let uri = "";
    const fn: ExtractFn = async (input) => {
      uri = input.uri;
      return { results: [pdfDoc] };
    };
    await extractDocument({ source: "a.pdf" }, deps(fn, { cwd: "/sess", statSize: async () => 10 }));
    expect(uri).toBe("/sess/a.pdf");
  });
  it("passes the request format through to the engine", async () => {
    const { fn, configs } = fakeExtract({ results: [pdfDoc] });
    await extractDocument({ source: "/a.pdf", format: "plain" }, deps(fn, { statSize: async () => 10 }));
    expect(configs[0].outputFormat).toBe("plain");
  });
  it("redacts URL credentials in the displayed source", async () => {
    const { fn } = fakeExtract({ results: [pdfDoc] });
    const r = await extractDocument({ source: "https://user:secret@x.com/a.pdf?token=abc" }, deps(fn));
    expect(r.source).not.toContain("secret");
    expect(r.source).not.toContain("abc");
    expect(r.source).toContain("x.com");
  });
});

describe("resolveSource", () => {
  it("passes URLs through unchanged", () => {
    expect(resolveSource("https://x/a.pdf", "/cwd")).toBe("https://x/a.pdf");
  });
  it("resolves relative paths against cwd", () => {
    expect(resolveSource("a.pdf", "/cwd")).toBe("/cwd/a.pdf");
  });
  it("leaves absolute paths absolute", () => {
    expect(resolveSource("/abs/a.pdf", "/cwd")).toBe("/abs/a.pdf");
  });
});

describe("redactSource", () => {
  it("strips userinfo and masks query values", () => {
    const out = redactSource("https://user:pass@host.com/doc.pdf?X-Amz-Signature=deadbeef&page=2");
    expect(out).not.toContain("pass");
    expect(out).not.toContain("deadbeef");
    expect(out).toContain("host.com");
    expect(out).toContain("doc.pdf");
    expect(out).toContain("REDACTED");
  });
  it("leaves local paths and clean URLs intact", () => {
    expect(redactSource("/tmp/a.pdf")).toBe("/tmp/a.pdf");
    expect(redactSource("https://host.com/a.pdf")).toBe("https://host.com/a.pdf");
  });
  it("redacts credential-bearing non-http URLs too", () => {
    expect(redactSource("ftp://user:pass@host.com/a.pdf")).not.toContain("pass");
  });
});

describe("renderResult", () => {
  it("includes a header, warnings, and the text", () => {
    const out = renderResult({
      text: "hello",
      source: "a.pdf",
      mimeType: "application/pdf",
      format: "markdown",
      pageCount: 2,
      truncated: false,
      scanned: true,
      encrypted: false,
      warnings: ["scanned document"],
    });
    expect(out).toContain("type: application/pdf");
    expect(out).toContain("flags: scanned");
    expect(out).toContain("warning: scanned document");
    expect(out.endsWith("hello")).toBe(true);
  });
});

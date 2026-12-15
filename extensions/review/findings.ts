/** The Finding model: lenient parsing of finder output, deterministic merge
 * (worst severity wins), and verifier verdicts — absent or unusable verdicts
 * fail open to "unverified". */

// ---------------------------------------------------------------------------
// Findings: schema, parsing, merge, verdicts
// ---------------------------------------------------------------------------

/** Finding severity classification. */
export type Severity = "critical" | "important" | "suggestion";
/** Numeric rank for sorting severities (lowest number = highest priority). */
export const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, important: 1, suggestion: 2 };

/** Structured code review finding identified by an analysis lens. */
export interface Finding {
  file: string;
  line?: number;
  severity: Severity;
  title: string;
  detail: string;
  recommendation?: string;
  /** Lenses that produced the finding (merged findings keep all origins). */
  lenses: string[];
}

/** The last JSON array in `text` that has entries `accepts` can use, wherever
 * it sits — fenced, bare, or wrapped in prose. A fence-matching regex used to
 * do this and lost whole outputs without a sound: a ``` inside a finding's
 * detail ended the block early and the truncated JSON failed, and a bare
 * array never matched at all. This walks brackets with string and escape
 * awareness instead. Candidates run from the end; a nested array (a field's
 * value) parses first but yields nothing usable, so the search continues
 * outward. Never treat a nested [] or array syntax in prose as a clean report. */
function lastJsonArray(text: string, accepts: (entries: unknown[]) => boolean): unknown[] | null {
  // The runner can prepend a model-resolution note to a bare answer.
  const answer = text.trim().replace(/^\[model fallback: [^\n]*\]\n/, "");
  if (/^\[\s*\]$/.test(answer) || /(?:^|\n)```(?:json)?\s*\[\s*\]\s*```$/i.test(answer)) return [];
  // A code-heavy finding can contain hundreds of short bracket pairs. Charge
  // for the scan instead of stopping after 500 candidates, with a minimum
  // cost to bound JSON.parse attempts on prose like "[ref]" repeated forever.
  let budget = 8_000_000;
  // The loop steps down by hand: lastIndexOf clamps a negative fromIndex to 0,
  // so a "for" update of lastIndexOf("[", start - 1) never leaves start 0.
  for (let start = text.lastIndexOf("["); start >= 0; start = start === 0 ? -1 : text.lastIndexOf("[", start - 1)) {
    if (budget <= 0) break;
    const limit = Math.min(text.length, start + budget);
    const end = matchingBracket(text, start, limit);
    budget -= Math.max(512, (end < 0 ? limit : end + 1) - start);
    if (end < 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      continue; // a "[" in prose or a string, not an array
    }
    if (!Array.isArray(parsed)) continue;
    if (accepts(parsed)) return parsed;
  }
  return null;
}

/** Index of the bracket closing the one at `start`, skipping string contents
 * and escapes; -1 when the search reaches its exclusive limit first. */
function matchingBracket(text: string, start: number, limit: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < limit; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const SEVERITIES = new Set<Severity>(["critical", "important", "suggestion"]);
const FIELD_MAX = 2_000;

function boundedString(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return s.length > FIELD_MAX ? s.slice(0, FIELD_MAX) + "…" : s;
}

/**
 * Parse a finder's findings from its final message. Lenient: takes the last
 * JSON array block, coerces fields, and drops structurally invalid entries
 * (no file, empty title) rather than failing the whole finder.
 */
export function parseFindings(text: string, lens: string): Finding[] {
  return parseFinderOutput(text, lens) ?? [];
}

/** Coverage requires a usable answer. Only an explicit [] means no findings. */
export function parseFinderOutput(text: string, lens: string): Finding[] | null {
  const arr = lastJsonArray(text, (entries) =>
    entries.some((e) => typeof e === "object" && e !== null && "file" in e && "title" in e),
  );
  if (!arr) return null;
  const out: Finding[] = [];
  for (const raw of arr) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    const file = boundedString(r.file);
    const title = boundedString(r.title);
    if (!file || !title) continue;
    const severity = SEVERITIES.has(r.severity as Severity) ? (r.severity as Severity) : "suggestion";
    const lineRaw = Number(r.line);
    out.push({
      file,
      line: Number.isFinite(lineRaw) && lineRaw >= 1 ? Math.floor(lineRaw) : undefined,
      severity,
      title,
      detail: boundedString(r.detail),
      recommendation: boundedString(r.recommendation) || undefined,
      lenses: [lens],
    });
  }
  return arr.length && !out.length ? null : out;
}

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(" ");
}

function maxSeverity(a: Severity, b: Severity): Severity {
  return SEVERITY_ORDER[a] <= SEVERITY_ORDER[b] ? a : b;
}

function severityThenLocation(a: Finding, b: Finding): number {
  return (
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    a.file.localeCompare(b.file) ||
    (a.line ?? 0) - (b.line ?? 0)
  );
}

/**
 * Merge finder outputs: same-file findings whose lines are near each other or
 * whose normalized titles match are one issue seen by two lenses — keep one,
 * take the worst severity (a merged verdict is never less alarming than its
 * inputs), and record every lens that found it.
 */
export function mergeFindings(lists: Finding[][]): Finding[] {
  const all = lists.flat();
  const byFile = new Map<string, Finding[]>();
  for (const f of all) {
    const list = byFile.get(f.file) ?? [];
    list.push(f);
    byFile.set(f.file, list);
  }
  const merged: Finding[] = [];
  for (const list of byFile.values()) {
    for (const f of list) {
      const dupe = merged.find((m) => {
        if (m.file !== f.file) return false;
        const sameTitle = normalizeTitle(m.title) === normalizeTitle(f.title);
        // Proximity needs both line numbers; without them only a title match merges.
        const near = m.line !== undefined && f.line !== undefined && Math.abs(m.line - f.line) <= 3;
        return sameTitle || near;
      });
      if (dupe) {
        dupe.severity = maxSeverity(dupe.severity, f.severity);
        if (!dupe.lenses.includes(f.lenses[0])) dupe.lenses.push(f.lenses[0]);
        if (!dupe.recommendation && f.recommendation) dupe.recommendation = f.recommendation;
        if (dupe.detail.length < f.detail.length) dupe.detail = f.detail;
      } else {
        merged.push({ ...f, lenses: [...f.lenses] });
      }
    }
  }
  return merged.sort(severityThenLocation);
}

/** Individual verdict emitted by the verification subagent for a candidate finding. */
export interface Verdict {
  id: number;
  verdict: "confirmed" | "rejected" | "downgraded";
  severity?: Severity;
  reason: string;
}

/** Parse the verifier's verdicts; null when absent or unusable (fail open). */
export function parseVerdicts(text: string): Verdict[] | null {
  const arr = lastJsonArray(text, (entries) =>
    entries.some((e) => typeof e === "object" && e !== null && "verdict" in e && "id" in e),
  );
  if (!arr) return null;
  const out: Verdict[] = [];
  for (const raw of arr) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    // Never round a malformed verdict onto a different candidate.
    const id = typeof r.id === "string" ? Number(r.id) : r.id;
    const verdict = r.verdict;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id < 1 ||
      (verdict !== "confirmed" && verdict !== "rejected" && verdict !== "downgraded")
    ) {
      continue;
    }
    out.push({
      id,
      verdict,
      severity: SEVERITIES.has(r.severity as Severity) ? (r.severity as Severity) : undefined,
      reason: boundedString(r.reason),
    });
  }
  // A non-empty array that yielded no valid verdicts is a broken verifier, not
  // a clean pass — treat it as unparseable so findings are labeled unverified.
  return arr.length > 0 && out.length === 0 ? null : out;
}

/** Outcome bundle combining confirmed findings, rejected candidates with rationale, and verification status. */
export interface VerifiedBundle {
  findings: Finding[];
  /** Candidates the verifier rejected, with reasons (for the report footer). */
  rejected: Array<{ finding: Finding; reason: string }>;
  /** True when the verify stage produced no usable verdicts. */
  unverified: boolean;
  /** Candidates the verifier returned no valid verdict for. They stay as
   * findings (fail-open), but a verifier that judged 10 of 25 must not read
   * as having verified 25 — the caller discloses the count. Absent on the
   * fail-open paths, where `unverified` already covers every candidate. */
  unverdicted?: number;
}

/** Apply verdicts to numbered candidates. Candidates without a verdict stay. */
export function applyVerdicts(candidates: Finding[], verdicts: Verdict[] | null): VerifiedBundle {
  if (verdicts === null) {
    return { findings: candidates, rejected: [], unverified: candidates.length > 0 };
  }
  const byId = new Map<number, Verdict>();
  for (const v of verdicts) {
    // A 0-based or hallucinated id must not re-target another candidate.
    if (v.id >= 1 && v.id <= candidates.length) byId.set(v.id, v);
  }
  const findings: Finding[] = [];
  const rejected: VerifiedBundle["rejected"] = [];
  let unverdicted = 0;
  candidates.forEach((finding, i) => {
    const v = byId.get(i + 1);
    if (!v) {
      findings.push(finding);
      unverdicted++;
      return;
    }
    if (v.verdict === "rejected") {
      rejected.push({ finding, reason: v.reason });
      return;
    }
    if (v.verdict === "downgraded" && v.severity) finding.severity = v.severity;
    findings.push(finding);
  });
  findings.sort(severityThenLocation);
  // A verifier that returned no usable verdict for any candidate verified
  // nothing: that is a failed stage, not a clean pass.
  return {
    findings,
    rejected,
    unverified: candidates.length > 0 && unverdicted === candidates.length,
    unverdicted,
  };
}

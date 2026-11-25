/**
 * Structural XML-like tag neutralization for all model-visible text originating from
 * transcripts, workspace files, tool calls/outputs, notes, or extraction model responses.
 *
 * Principled Unicode normalization rule (Invariant 7):
 * 1. Detect any tag-like sequence opened by `<` or a confusable open-angle character.
 * 2. Within the candidate tag sequence, strip all Unicode `Default_Ignorable_Code_Point`
 *    characters (including `\p{Cf}`, variation selectors U+FE00..FE0F / U+E0100..E01EF, Hangul
 *    fillers U+3164 / U+115F / U+1160 / U+FFA0, soft hyphen, CGJ), apply `NFKD` compatibility
 *    decomposition, strip all combining marks (`\p{Mn}`, `\p{Me}`), and map any character whose
 *    confusable skeleton is `<`, `>`, `/`, or `-` (including all `\p{Pd}` dash punctuation and
 *    minus look-alikes) to its ASCII form.
 * 3. If the resulting normalized tag name matches a protected structural tag, neutralize the
 *    enclosing brackets to `&lt;` / `&gt;` and strip default-ignorable / combining characters
 *    within the neutralized tag.
 */

export const STRUCTURAL_TAG_NAMES = [
  "context-packet",
  "context-data",
  "grounding-drift",
  "session-observation-ledger",
  "active-ledger",
  "discarded-span",
  "span-turn",
  "summary",
  "previous-summary",
  "conversation",
  "recalled-output",
  "tool-output",
  "user-messages",
  "existing-user-rules",
] as const;

const STRUCTURAL_TAG_SET = new Set<string>(STRUCTURAL_TAG_NAMES);

/**
 * Confusable skeletons for `<`, `>`, `/`, and `-` (UTS #39 + Unicode bracket/math/dash classes).
 * Exported so property tests can generate inputs directly from the rule's character classes.
 */
export const OPEN_ANGLE_CONFUSABLES = [
  "<", // U+003C LESS-THAN SIGN
  "\u00AB", // « LEFT-POINTING DOUBLE ANGLE QUOTATION MARK
  "\u02C2", // ˂ MODIFIER LETTER LEFT ARROWHEAD
  "\u02F1", // ˱ MODIFIER LETTER LOW LEFT ARROWHEAD
  "\u1438", // ᐸ CANADIAN SYLLABICS PA
  "\u2039", // ‹ SINGLE LEFT-POINTING ANGLE QUOTATION MARK
  "\u226A", // ≪ MUCH LESS-THAN
  "\u227A", // ≺ PRECEDES
  "\u22D6", // ⋖ LESS-THAN WITH DOT
  "\u22D8", // ⋘ VERY MUCH LESS-THAN
  "\u2329", // 〈 LEFT-POINTING ANGLE BRACKET (canonical decomposition of U+3008)
  "\u276C", // ❬ MEDIUM LEFT-POINTING ANGLE BRACKET ORNAMENT
  "\u276E", // ❮ HEAVY LEFT-POINTING ANGLE QUOTATION MARK ORNAMENT
  "\u2770", // ❰ HEAVY LEFT-POINTING ANGLE BRACKET ORNAMENT
  "\u27E8", // ⟨ MATHEMATICAL LEFT ANGLE BRACKET
  "\u27EA", // ⟪ MATHEMATICAL LEFT DOUBLE ANGLE BRACKET
  "\u2991", // ⦑ LEFT ANGLE BRACKET WITH DOT
  "\u29FC", // ⧼ LEFT-POINTING CURVED ANGLE BRACKET
  "\u3008", // 〈 LEFT ANGLE BRACKET
  "\u300A", // 《 LEFT DOUBLE ANGLE BRACKET
  "\uFE64", // ﹤ SMALL LESS-THAN SIGN
  "\uFF1C", // ＜ FULLWIDTH LESS-THAN SIGN
] as const;

export const CLOSE_ANGLE_CONFUSABLES = [
  ">", // U+003E GREATER-THAN SIGN
  "\u00BB", // » RIGHT-POINTING DOUBLE ANGLE QUOTATION MARK
  "\u02C3", // ˃ MODIFIER LETTER RIGHT ARROWHEAD
  "\u02F2", // ˲ MODIFIER LETTER LOW RIGHT ARROWHEAD
  "\u1433", // ᐳ CANADIAN SYLLABICS PO
  "\u203A", // › SINGLE RIGHT-POINTING ANGLE QUOTATION MARK
  "\u226B", // ≫ MUCH GREATER-THAN
  "\u227B", // ≻ SUCCEEDS
  "\u22D7", // ⋗ GREATER-THAN WITH DOT
  "\u22D9", // ⋙ VERY MUCH GREATER-THAN
  "\u232A", // 〉 RIGHT-POINTING ANGLE BRACKET (canonical decomposition of U+3009)
  "\u276D", // ❭ MEDIUM RIGHT-POINTING ANGLE BRACKET ORNAMENT
  "\u276F", // ❯ HEAVY RIGHT-POINTING ANGLE QUOTATION MARK ORNAMENT
  "\u2771", // ❱ HEAVY RIGHT-POINTING ANGLE BRACKET ORNAMENT
  "\u27E9", // ⟩ MATHEMATICAL RIGHT ANGLE BRACKET
  "\u27EB", // ⟫ MATHEMATICAL RIGHT DOUBLE ANGLE BRACKET
  "\u2992", // ⦒ RIGHT ANGLE BRACKET WITH DOT
  "\u29FD", // ⧽ RIGHT-POINTING CURVED ANGLE BRACKET
  "\u3009", // 〉 RIGHT ANGLE BRACKET
  "\u300B", // 》 RIGHT DOUBLE ANGLE BRACKET
  "\uFE65", // ﹥ SMALL GREATER-THAN SIGN
  "\uFF1E", // ＞ FULLWIDTH GREATER-THAN SIGN
] as const;

export const SLASH_CONFUSABLES = [
  "/", // U+002F SOLIDUS
  "\\", // U+005C REVERSE SOLIDUS
  "\u1735", // ᜵ PHILIPPINE SINGLE PUNCTUATION
  "\u2044", // ⁄ FRACTION SLASH
  "\u2215", // ∕ DIVISION SLASH
  "\u2216", // ∖ SET MINUS
  "\u2571", // ╱ BOX DRAWINGS LIGHT DIAGONAL UPPER RIGHT TO LOWER LEFT
  "\u2572", // ╲ BOX DRAWINGS LIGHT DIAGONAL UPPER LEFT TO LOWER RIGHT
  "\u29F5", // ⧵ REVERSE SOLIDUS OPERATOR
  "\u29F8", // ⧸ BIG SOLIDUS
  "\u29F9", // ⧹ BIG REVERSE SOLIDUS
  "\u3033", // 〳 VERTICAL KANA REPEAT MARK UPPER HALF
  "\u31D3", // ㇓ CJK STROKE SP
  "\u4E3F", // 丿 CJK UNIFIED IDEOGRAPH-4E3F
  "\uFE68", // ﹨ SMALL REVERSE SOLIDUS
  "\uFF0F", // ／ FULLWIDTH SOLIDUS
  "\uFF3C", // ＼ FULLWIDTH REVERSE SOLIDUS
] as const;

/** Cross-script letter homoglyphs (UTS #39 Cyrillic, Greek, Armenian, Cherokee, and Latin-extended skeletons that survive NFKD). */
const LETTER_CONFUSABLES_MAP: Readonly<Record<string, string>> = {
  // Cyrillic lowercase & uppercase
  "\u0430": "a", "\u0410": "A",
  "\u0412": "B",
  "\u0441": "c", "\u0421": "C",
  "\u0501": "d", "\u050D": "d",
  "\u0435": "e", "\u0415": "E", "\u0454": "e",
  "\u0456": "i", "\u0406": "I", "\u04C0": "I", "\u04CF": "l",
  "\u0458": "j", "\u0408": "J",
  "\u043A": "k", "\u041A": "K",
  "\u043C": "m", "\u041C": "M",
  "\u043D": "h", "\u041D": "H", "\u04BB": "h",
  "\u043E": "o", "\u041E": "O",
  "\u0440": "p", "\u0420": "P",
  "\u051B": "q",
  "\u0433": "r",
  "\u0455": "s", "\u0405": "S",
  "\u0442": "t", "\u0422": "T",
  "\u0443": "y", "\u0423": "Y",
  "\u0475": "v",
  "\u051D": "w",
  "\u0445": "x", "\u0425": "X",
  // Greek lowercase & uppercase
  "\u03B1": "a", "\u0391": "A",
  "\u03B2": "b", "\u0392": "B",
  "\u03F2": "c", "\u03F9": "C",
  "\u03B5": "e", "\u0395": "E",
  "\u0396": "Z",
  "\u0397": "H",
  "\u03B9": "i", "\u0399": "I",
  "\u03BA": "k", "\u039A": "K",
  "\u039C": "M",
  "\u03BD": "v", "\u039D": "N",
  "\u03BF": "o", "\u039F": "O",
  "\u03C1": "p", "\u03A1": "P",
  "\u03C2": "c",
  "\u03C4": "t", "\u03A4": "T",
  "\u03C5": "u", "\u03A5": "Y",
  "\u03C7": "x", "\u03A7": "X",
  // Armenian lowercase & uppercase (UTS #39)
  "\u0561": "a", "\u0531": "A",
  "\u0581": "g",
  "\u0570": "h", "\u0540": "H",
  "\u0575": "j",
  "\u0574": "m",
  "\u0578": "n", "\u057C": "n", "\u0548": "N",
  "\u0585": "o", "\u0555": "O",
  "\u054A": "P",
  "\u057D": "u", "\u054D": "S",
  "\u0582": "u",
  "\u057E": "v",
  // Cherokee & Latin-extended / IPA look-alikes that survive NFKD
  "\u0131": "i",
  "\u0237": "j",
  "\u0251": "a",
  "\u0261": "g",
  "\u026A": "i",
  "\u0274": "n",
  "\u0280": "r",
  "\u028F": "y",
  "\u029C": "h",
  "\u029F": "l",
  "\u1D04": "c",
  "\u1D05": "d",
  "\u1D07": "e",
  "\u1D0B": "k",
  "\u1D0D": "m",
  "\u1D0F": "o",
  "\u1D18": "p",
  "\u1D1B": "t",
  "\u1D1C": "u",
  "\u1D20": "v",
  "\u1D21": "w",
  "\u1D22": "z",
  "\u13A0": "D", "\u13A1": "R", "\u13A2": "T", "\u13A9": "Y", "\u13AA": "A",
  "\u13AB": "J", "\u13AC": "E", "\u13B3": "W", "\u13B7": "M", "\u13BB": "H",
  "\u13BD": "G", "\u13BE": "B", "\u13C0": "O", "\u13C2": "h", "\u13C3": "Z",
  "\u13CF": "b", "\u13DA": "S", "\u13DE": "L", "\u13DF": "C", "\u13E2": "P",
  "\u13E6": "K", "\u13EE": "V", "\u13F4": "B",
};

const LETTER_CONFUSABLE_RE = new RegExp(
  `[${Object.keys(LETTER_CONFUSABLES_MAP)
    .map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("")}]`,
  "gu",
);

/** Hyphen/minus look-alikes outside `\p{Pd}` (all `\p{Pd}` dash punctuation is matched by property). */
export const HYPHEN_EXTRA_CONFUSABLES = [
  "\u02D7", // ˗ MODIFIER LETTER MINUS SIGN
  "\u2043", // ⁃ HYPHEN BULLET
  "\u207B", // ⁻ SUPERSCRIPT MINUS
  "\u208B", // ₋ SUBSCRIPT MINUS
  "\u2212", // − MINUS SIGN
  "\u2500", // ─ BOX DRAWINGS LIGHT HORIZONTAL
  "\u2501", // ━ BOX DRAWINGS HEAVY HORIZONTAL
  "\u2796", // ➖ HEAVY MINUS SIGN
  "\u30FC", // ー KATAKANA-HIRAGANA PROLONGED SOUND MARK
] as const;

const OPEN_ANGLE_SET = new Set<string>(OPEN_ANGLE_CONFUSABLES);
const CLOSE_ANGLE_SET = new Set<string>(CLOSE_ANGLE_CONFUSABLES);

function escapeForCharClass(chars: readonly string[]): string {
  return chars
    .map((ch) => {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x80) return `\\x${cp.toString(16).padStart(2, "0")}`;
      return cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\u{${cp.toString(16)}}`;
    })
    .join("");
}

const OPEN_ANGLE_RE = new RegExp(`[${escapeForCharClass(OPEN_ANGLE_CONFUSABLES)}]`, "u");
const DEFAULT_IGNORABLE_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u034F\u180E\u3164\uFFA0]/gu;
const COMBINING_MARKS_RE = /[\p{Mn}\p{Me}]/gu;
const SLASH_CONFUSABLE_RE = new RegExp(`[${escapeForCharClass(SLASH_CONFUSABLES)}]`, "gu");
const HYPHEN_CONFUSABLE_RE = new RegExp(`[\\p{Pd}${escapeForCharClass(HYPHEN_EXTRA_CONFUSABLES)}]`, "gu");

function isOpenAngle(ch: string): boolean {
  if (OPEN_ANGLE_SET.has(ch)) return true;
  if (ch.charCodeAt(0) >= 0x80) {
    const nfkd = ch.normalize("NFKD");
    return nfkd === "<";
  }
  return false;
}

function isCloseAngle(ch: string): boolean {
  if (CLOSE_ANGLE_SET.has(ch)) return true;
  if (ch.charCodeAt(0) >= 0x80) {
    const nfkd = ch.normalize("NFKD");
    return nfkd === ">";
  }
  return false;
}

function hasAnyOpenAngle(text: string): boolean {
  if (OPEN_ANGLE_RE.test(text)) return true;
  // Also catch any exotic compatibility code point whose NFKD is `<`.
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) >= 0x80 && text[i]!.normalize("NFKD") === "<") return true;
  }
  return false;
}

function normalizeTagSkeleton(rawAfterOpen: string): string {
  return rawAfterOpen
    .replace(DEFAULT_IGNORABLE_RE, "")
    .normalize("NFKD")
    .replace(COMBINING_MARKS_RE, "")
    .replace(DEFAULT_IGNORABLE_RE, "")
    .replace(SLASH_CONFUSABLE_RE, "/")
    .replace(HYPHEN_CONFUSABLE_RE, "-")
    .replace(LETTER_CONFUSABLE_RE, (ch) => LETTER_CONFUSABLES_MAP[ch] ?? ch);
}

function extractLeadingStructuralTagName(
  rawAfterOpen: string,
  allowedTags: ReadonlySet<string> = STRUCTURAL_TAG_SET,
): string | undefined {
  const cleaned = normalizeTagSkeleton(rawAfterOpen);
  // Match any non-name delimiter after the tag name (whitespace, `/`, `>`, quotes, `=`, `:`, `;`, etc.)
  // while keeping longer distinct tag names like `<context-data-extra>` or `<summary2>` untouched.
  const match = /^\s*\/?\s*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])/.exec(cleaned);
  if (!match) return undefined;
  const tagName = match[1]!.toLowerCase();
  return allowedTags.has(tagName) ? tagName : undefined;
}

export function neutralizeStructuralTags(
  text: string,
  tagNames: ReadonlySet<string> = STRUCTURAL_TAG_SET,
): string {
  if (!text || !hasAnyOpenAngle(text)) return text;

  const chars = [...text];
  let out = "";
  let cursor = 0;

  while (cursor < chars.length) {
    const ch = chars[cursor]!;
    if (!isOpenAngle(ch)) {
      out += ch;
      cursor += 1;
      continue;
    }

    // Scan forward until a closing angle bracket, another opening angle bracket, or EOF.
    let end = cursor + 1;
    let foundClose = false;
    while (end < chars.length) {
      const next = chars[end]!;
      if (isCloseAngle(next)) {
        foundClose = true;
        break;
      }
      if (isOpenAngle(next)) {
        break;
      }
      end += 1;
    }

    const inner = chars.slice(cursor + 1, end).join("");
    const tagName = extractLeadingStructuralTagName(inner, tagNames);

    if (tagName) {
      const sanitizedInner = inner
        .replace(DEFAULT_IGNORABLE_RE, "")
        .replace(COMBINING_MARKS_RE, "");
      if (foundClose) {
        out += `&lt;${sanitizedInner}&gt;`;
        cursor = end + 1;
      } else {
        out += `&lt;${sanitizedInner}`;
        cursor = end;
      }
      continue;
    }

    out += ch;
    cursor += 1;
  }

  return out;
}

export function escapeXmlAttribute(value: string): string {
  return neutralizeStructuralTags(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

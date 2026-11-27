/**
 * Serialize a schema.org object for a `<script type="application/ld+json">`
 * block.
 *
 * JSON.stringify leaves `<` alone, and the HTML parser ends a script element
 * at the first `</script` it sees, wherever that falls. A shop name, card name
 * or any other stored string containing `</script>` therefore closed the block
 * and whatever followed ran as markup on the page (stored XSS, 2026-11 audit).
 * Escaping `<`, `>` and `&` as unicode escapes keeps the JSON identical once
 * parsed while making it inert as HTML. The line and paragraph separators
 * (code points 0x2028 and 0x2029) are escaped too: they are legal in JSON but
 * line terminators to older script parsers.
 *
 * Every JSON-LD block in the app goes through this. Never pass a bare
 * JSON.stringify to dangerouslySetInnerHTML.
 */

// Built from char codes so this source file never contains the raw characters.
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

export function jsonLdScript(data: unknown): string {
    return JSON.stringify(data)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .split(LINE_SEPARATOR).join('\\u2028')
        .split(PARAGRAPH_SEPARATOR).join('\\u2029');
}

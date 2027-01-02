/**
 * Rows (arrays of values) as CSV text that opens cleanly in Excel, Numbers and Google Sheets.
 *
 * Text that starts like a formula gets a leading apostrophe: visitors type their own names, and a
 * spreadsheet would otherwise run "=HYPERLINK(...)" when an admin opens the export. The byte order mark
 * makes Excel read it as UTF-8, so accented names survive.
 */
export function toCsv(rows) {
  const cell = (value) => {
    const text = String(value ?? "");
    const safe = typeof value === "string" && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
}

export function csvCell(c, v) {
  if (c.type === 'money') return v === null || v === undefined ? '' : (v / 100).toFixed(2);
  if (typeof v === 'number') return String(v);
  // Text starting with these characters would run as a formula in a spreadsheet.
  const s = String(v ?? '');
  return `"${(/^\s*[=+\-@]|^[\t\r\n]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
}
export const csvText = ({ columns, rows }) => [
  columns.map((c) => csvCell({ type: 'text' }, c.label)), ...rows.map((r) => columns.map((c) => csvCell(c, r[c.key]))),
].map((r) => r.join(',')).join('\r\n');

export function saveFile(text, name, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export const saveCsv = (data, name) => saveFile(`\ufeff${csvText(data)}`, `${name}.csv`, 'text/csv');

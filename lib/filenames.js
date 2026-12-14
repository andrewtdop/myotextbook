// Turn a project name into a clean download filename: "1483 reader test" -> "1483 reader test.pdf"
export function cleanFileName(name, ext) {
  let base = String(name ?? "")
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[<>:"/\\|?*]/g, " ") // not allowed in Windows/macOS filenames
    .replace(/\s+/g, " ")
    .trim();
  base = [...base].slice(0, 120).join("").replace(/^[. ]+|[. ]+$/g, "");
  if (!base) base = "Untitled";
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base += " project"; // reserved on Windows
  return `${base}.${ext}`;
}

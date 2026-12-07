import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

/**
 * Stamps a per-buyer footer on every page of a PDF, so a leaked copy is
 * traceable to the account that bought it. Returns the original bytes
 * unchanged if the PDF can't be parsed (encrypted, malformed) — delivery must
 * never fail because watermarking did.
 */
export async function watermarkPdf(input: Uint8Array, label: string): Promise<Uint8Array> {
  try {
    const pdf = await PDFDocument.load(input, { ignoreEncryption: true });
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const text = label.slice(0, 120);
    const size = 7;
    for (const page of pdf.getPages()) {
      const { width } = page.getSize();
      const w = font.widthOfTextAtSize(text, size);
      for (const y of [14, 806]) {
        page.drawText(text, { x: Math.max(8, (width - w) / 2), y, size, font, color: rgb(0.5, 0.5, 0.5), opacity: 0.6 });
      }
    }
    return await pdf.save();
  } catch {
    return input;
  }
}

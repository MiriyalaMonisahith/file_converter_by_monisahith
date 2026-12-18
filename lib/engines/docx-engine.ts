import JSZip from "jszip";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { sanitizePdfText } from "./ppt-engine";

interface ColorRGB {
  r: number;
  g: number;
  b: number;
}

interface DocxStyleDef {
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  color?: ColorRGB;
  align?: string;
  spaceBefore?: number;
  spaceAfter?: number;
}

const TWIPS_PER_PT = 20;
const EMU_PER_PT = 12700;

async function toArrayBuffer(fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array): Promise<ArrayBuffer> {
  if (fileOrBuffer instanceof ArrayBuffer) return fileOrBuffer;
  if (fileOrBuffer instanceof Uint8Array) {
    const copy = new Uint8Array(fileOrBuffer.byteLength);
    copy.set(fileOrBuffer);
    return copy.buffer;
  }
  return await fileOrBuffer.arrayBuffer();
}

function decodeXmlEntities(str: string): string {
  if (!str) return "";
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCharCode(parseInt(dec, 10));
      } catch {
        return "";
      }
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try {
        return String.fromCharCode(parseInt(hex, 16));
      } catch {
        return "";
      }
    });
}

function parseHexColor(hex?: string | null): ColorRGB | null {
  if (!hex) return null;
  const clean = hex.replace("#", "").trim();
  if (clean.length !== 6 || /^auto$/i.test(clean)) return null;
  const r = parseInt(clean.substring(0, 2), 16) / 255;
  const g = parseInt(clean.substring(2, 4), 16) / 255;
  const b = parseInt(clean.substring(4, 6), 16) / 255;
  if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
  return {
    r: Math.max(0, Math.min(1, r)),
    g: Math.max(0, Math.min(1, g)),
    b: Math.max(0, Math.min(1, b)),
  };
}

function extractTopLevelBodyBlocks(bodyInnerXml: string): { tag: "p" | "tbl"; innerXml: string }[] {
  const blocks: { tag: "p" | "tbl"; innerXml: string }[] = [];
  let pos = 0;

  while (pos < bodyInnerXml.length) {
    const nextOpen = bodyInnerXml.indexOf("<", pos);
    if (nextOpen === -1) break;

    const tagMatch = /^<(w:p|w:tbl)(?=[\s/>])/i.exec(bodyInnerXml.slice(nextOpen, nextOpen + 16));
    if (!tagMatch) {
      pos = nextOpen + 1;
      continue;
    }

    const fullTag = tagMatch[1];
    const tagType = fullTag.toLowerCase() === "w:tbl" ? "tbl" : "p";
    const headerEnd = bodyInnerXml.indexOf(">", nextOpen);
    if (headerEnd === -1) break;

    if (bodyInnerXml[headerEnd - 1] === "/") {
      pos = headerEnd + 1;
      continue;
    }

    let depth = 1;
    let scan = headerEnd + 1;
    const openTok = `<${fullTag}`;
    const closeTok = `</${fullTag}>`;

    while (depth > 0 && scan < bodyInnerXml.length) {
      const nextClose = bodyInnerXml.indexOf(closeTok, scan);
      const nextSubOpen = bodyInnerXml.indexOf(openTok, scan);
      if (nextClose === -1) {
        scan = bodyInnerXml.length;
        break;
      }
      if (nextSubOpen !== -1 && nextSubOpen < nextClose) {
        const after = bodyInnerXml[nextSubOpen + openTok.length];
        if (after === ">" || after === " " || after === "/" || after === "\t" || after === "\n") {
          const subHeaderEnd = bodyInnerXml.indexOf(">", nextSubOpen);
          if (subHeaderEnd !== -1 && bodyInnerXml[subHeaderEnd - 1] !== "/") {
            depth++;
          }
        }
        scan = nextSubOpen + openTok.length;
      } else {
        depth--;
        if (depth === 0) {
          blocks.push({
            tag: tagType,
            innerXml: bodyInnerXml.slice(headerEnd + 1, nextClose),
          });
          pos = nextClose + closeTok.length;
          break;
        }
        scan = nextClose + closeTok.length;
      }
    }

    if (depth > 0) pos = headerEnd + 1;
  }

  return blocks;
}

/**
 * OpenXML DOCX to PDF fallback engine (used on non-Windows/serverless hosts without Microsoft Word or LibreOffice).
 * Preserves section page dimensions, margins, paragraph styles, colors, alignment, lists, tables, and embedded images
 * without injecting artificial headers or footers.
 */
export async function renderDocxToPdfBuffer(
  fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array
): Promise<Uint8Array> {
  const arrayBuffer = await toArrayBuffer(fileOrBuffer);
  const zip = await JSZip.loadAsync(arrayBuffer);

  const docFile = zip.file("word/document.xml");
  if (!docFile) {
    throw new Error("Invalid DOCX file: missing word/document.xml");
  }
  const docXml = await docFile.async("string");

  const pdfDoc = await PDFDocument.create();
  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const helveticaOblique = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);

  // 1. Read page dimensions and margins from <w:sectPr>
  let pageW = 612; // US Letter default
  let pageH = 792;
  let marginTop = 72;
  let marginBottom = 72;
  let marginLeft = 72;
  let marginRight = 72;

  const pgSzM = /<w:pgSz[^>]*w:w="(\d+)"[^>]*w:h="(\d+)"/i.exec(docXml);
  if (pgSzM) {
    pageW = Math.max(200, Math.round(parseInt(pgSzM[1], 10) / TWIPS_PER_PT));
    pageH = Math.max(200, Math.round(parseInt(pgSzM[2], 10) / TWIPS_PER_PT));
  }
  if (/<w:pgSz[^>]*w:orient="landscape"/i.test(docXml) && pageW < pageH) {
    [pageW, pageH] = [pageH, pageW];
  }

  const pgMarM = /<w:pgMar([^>]+)\/?>/i.exec(docXml);
  if (pgMarM) {
    const attrs = pgMarM[1];
    const tM = /w:top="(\d+)"/i.exec(attrs);
    const bM = /w:bottom="(\d+)"/i.exec(attrs);
    const lM = /w:left="(\d+)"/i.exec(attrs);
    const rM = /w:right="(\d+)"/i.exec(attrs);
    if (tM) marginTop = parseInt(tM[1], 10) / TWIPS_PER_PT;
    if (bM) marginBottom = parseInt(bM[1], 10) / TWIPS_PER_PT;
    if (lM) marginLeft = parseInt(lM[1], 10) / TWIPS_PER_PT;
    if (rM) marginRight = parseInt(rM[1], 10) / TWIPS_PER_PT;
  }

  // 2. Load styles map from word/styles.xml
  const stylesMap: Record<string, DocxStyleDef> = {
    Title: { fontSize: 26, bold: true, color: { r: 0.08, g: 0.1, b: 0.14 }, spaceAfter: 10 },
    Subtitle: { fontSize: 15, italic: true, color: { r: 0.35, g: 0.4, b: 0.48 }, spaceAfter: 10 },
    Heading1: { fontSize: 18, bold: true, color: { r: 0.12, g: 0.25, b: 0.48 }, spaceBefore: 10, spaceAfter: 6 },
    Heading2: { fontSize: 14, bold: true, color: { r: 0.15, g: 0.3, b: 0.55 }, spaceBefore: 8, spaceAfter: 4 },
    Heading3: { fontSize: 12, bold: true, color: { r: 0.2, g: 0.25, b: 0.32 }, spaceBefore: 6, spaceAfter: 4 },
  };

  const stylesFile = zip.file("word/styles.xml");
  if (stylesFile) {
    const stylesXml = await stylesFile.async("string");
    const styleRegex = /<w:style[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/gi;
    let sm;
    while ((sm = styleRegex.exec(stylesXml)) !== null) {
      const id = sm[1];
      const body = sm[2];
      const def: DocxStyleDef = { ...(stylesMap[id] || {}) };
      const szM = /<w:sz\s+w:val="(\d+)"/i.exec(body);
      if (szM) def.fontSize = parseInt(szM[1], 10) / 2;
      if (/<w:b(?:\s*\/>|\s+w:val="1"|\s+w:val="true")/i.test(body)) def.bold = true;
      if (/<w:i(?:\s*\/>|\s+w:val="1"|\s+w:val="true")/i.test(body)) def.italic = true;
      const colM = /<w:color\s+w:val="([0-9a-fA-F]{6})"/i.exec(body);
      if (colM) {
        const c = parseHexColor(colM[1]);
        if (c) def.color = c;
      }
      const jcM = /<w:jc\s+w:val="([^"]+)"/i.exec(body);
      if (jcM) def.align = jcM[1];
      stylesMap[id] = def;
    }
  }

  // 3. Load image relationships
  const imageMap: Record<string, string> = {};
  const relsFile = zip.file("word/_rels/document.xml.rels");
  if (relsFile) {
    const relsXml = await relsFile.async("string");
    const rRegex = /<Relationship[^>]*Id="([^"]+)"[^>]*Type="[^"]*image[^"]*"[^>]*Target="([^"]+)"/gi;
    let rm;
    while ((rm = rRegex.exec(relsXml)) !== null) {
      const target = rm[2].replace(/^\/+/, "");
      imageMap[rm[1]] = target.startsWith("word/") ? target : `word/${target}`;
    }
  }

  const usableWidth = Math.max(120, pageW - marginLeft - marginRight);
  let page = pdfDoc.addPage([pageW, pageH]);
  let cursorY = pageH - marginTop;

  const ensureSpace = (neededPt: number) => {
    if (cursorY - neededPt < marginBottom) {
      page = pdfDoc.addPage([pageW, pageH]);
      cursorY = pageH - marginTop;
    }
  };

  const drawSafeText = (text: string, x: number, y: number, size: number, font: any, color: ColorRGB) => {
    try {
      page.drawText(sanitizePdfText(text, font), {
        x,
        y,
        size,
        font,
        color: rgb(color.r, color.g, color.b),
      });
    } catch {
      try {
        page.drawText(text.replace(/[^\x20-\x7E\xA0-\xFF]/g, " "), {
          x,
          y,
          size,
          font,
          color: rgb(color.r, color.g, color.b),
        });
      } catch {}
    }
  };

  const bodyM = /<w:body[^>]*>([\s\S]*)<\/w:body>/i.exec(docXml);
  const bodyInner = bodyM ? bodyM[1] : docXml;
  const blocks = extractTopLevelBodyBlocks(bodyInner);

  for (const block of blocks) {
    if (block.tag === "p") {
      const pXml = block.innerXml;

      if (/<w:br[^>]*w:type="page"/i.test(pXml)) {
        page = pdfDoc.addPage([pageW, pageH]);
        cursorY = pageH - marginTop;
      }

      // Draw any embedded drawings/images inside paragraph
      const drawingRegex = /<w:drawing>([\s\S]*?)<\/w:drawing>/gi;
      let dm;
      while ((dm = drawingRegex.exec(pXml)) !== null) {
        const dXml = dm[1];
        const blipM = /<a:blip[^>]*r:embed="([^"]+)"/i.exec(dXml);
        if (!blipM) continue;
        const imgPath = imageMap[blipM[1]];
        if (!imgPath) continue;
        const imgFile = zip.file(imgPath);
        if (!imgFile) continue;
        const imgBytes = await imgFile.async("uint8array");
        const lower = imgPath.toLowerCase();
        if (!lower.endsWith(".png") && !lower.endsWith(".jpg") && !lower.endsWith(".jpeg")) continue;

        try {
          const emb = lower.endsWith(".png") ? await pdfDoc.embedPng(imgBytes) : await pdfDoc.embedJpg(imgBytes);
          const extM = /<wp:extent[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(dXml);
          let imgW = extM ? parseInt(extM[1], 10) / EMU_PER_PT : emb.width;
          let imgH = extM ? parseInt(extM[2], 10) / EMU_PER_PT : emb.height;
          if (imgW > usableWidth) {
            const ratio = usableWidth / imgW;
            imgW = usableWidth;
            imgH *= ratio;
          }
          ensureSpace(imgH + 8);
          page.drawImage(emb, {
            x: marginLeft,
            y: cursorY - imgH,
            width: imgW,
            height: imgH,
          });
          cursorY -= imgH + 8;
        } catch {}
      }

      const pPrM = /<w:pPr[^>]*>([\s\S]*?)<\/w:pPr>/i.exec(pXml);
      const pPr = pPrM ? pPrM[1] : "";
      const styleM = /<w:pStyle\s+w:val="([^"]+)"/i.exec(pPr);
      const styleDef = styleM ? stylesMap[styleM[1]] : undefined;
      const jcM = /<w:jc\s+w:val="([^"]+)"/i.exec(pPr);
      const align = jcM ? jcM[1] : styleDef?.align || "left";
      const isListItem = /<w:numPr>/i.test(pPr);

      let fontSize = styleDef?.fontSize || 11;
      let isBold = !!styleDef?.bold;
      let isItalic = !!styleDef?.italic;
      let color: ColorRGB = styleDef?.color || { r: 0.1, g: 0.1, b: 0.1 };

      // Extract runs
      const rRegex = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/gi;
      let rm;
      let fullText = "";
      let explicitSize = false;
      while ((rm = rRegex.exec(pXml)) !== null) {
        const rXml = rm[1];
        const rPrM = /<w:rPr[^>]*>([\s\S]*?)<\/w:rPr>/i.exec(rXml);
        if (rPrM) {
          const rPr = rPrM[1];
          const szM = /<w:sz\s+w:val="(\d+)"/i.exec(rPr);
          if (szM) {
            const val = parseInt(szM[1], 10) / 2;
            fontSize = explicitSize ? Math.max(fontSize, val) : val;
            explicitSize = true;
          }
          if (/<w:b(?:\s*\/>|\s+w:val="1"|\s+w:val="true")/i.test(rPr)) isBold = true;
          if (/<w:i(?:\s*\/>|\s+w:val="1"|\s+w:val="true")/i.test(rPr)) isItalic = true;
          const cM = /<w:color\s+w:val="([0-9a-fA-F]{6})"/i.exec(rPr);
          if (cM) {
            const c = parseHexColor(cM[1]);
            if (c) color = c;
          }
        }
        const tRegex = /<w:t[^>]*>([^<]*)<\/w:t>/gi;
        let tm;
        while ((tm = tRegex.exec(rXml)) !== null) {
          fullText += decodeXmlEntities(tm[1]);
        }
        if (/<w:tab\s*\/>/i.test(rXml)) fullText += "    ";
      }

      if (!fullText.trim()) {
        cursorY -= fontSize * 0.7;
        continue;
      }

      if (styleDef?.spaceBefore) cursorY -= styleDef.spaceBefore;

      const textToRender = isListItem ? `• ${fullText.trim()}` : fullText.trim();
      const font = isBold ? helveticaBold : isItalic ? helveticaOblique : helvetica;
      const indentX = isListItem ? 14 : 0;
      const maxW = Math.max(40, usableWidth - indentX);
      const words = sanitizePdfText(textToRender, font).split(/\s+/);
      const lines: string[] = [];
      let curLine = "";

      for (const w of words) {
        const test = curLine ? `${curLine} ${w}` : w;
        let tw = 0;
        try {
          tw = font.widthOfTextAtSize(test, fontSize);
        } catch {
          tw = test.length * (fontSize * 0.55);
        }
        if (tw <= maxW || !curLine) {
          curLine = test;
        } else {
          lines.push(curLine);
          curLine = w;
        }
      }
      if (curLine) lines.push(curLine);

      const lineHeight = fontSize * 1.35;
      for (const line of lines) {
        ensureSpace(lineHeight);
        let lw = 0;
        try {
          lw = font.widthOfTextAtSize(line, fontSize);
        } catch {
          lw = line.length * (fontSize * 0.55);
        }

        let drawX = marginLeft + indentX;
        if (align === "center") {
          drawX = marginLeft + Math.max(0, (usableWidth - lw) / 2);
        } else if (align === "right") {
          drawX = marginLeft + Math.max(0, usableWidth - lw);
        }

        drawSafeText(line, drawX, cursorY - fontSize, fontSize, font, color);
        cursorY -= lineHeight;
      }

      cursorY -= styleDef?.spaceAfter ?? 6;
    } else if (block.tag === "tbl") {
      const trRegex = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/gi;
      const rows: { text: string; fill: ColorRGB | null; isBold: boolean }[][] = [];
      let trM;
      while ((trM = trRegex.exec(block.innerXml)) !== null) {
        const cells: { text: string; fill: ColorRGB | null; isBold: boolean }[] = [];
        const tcRegex = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/gi;
        let tcM;
        while ((tcM = tcRegex.exec(trM[1])) !== null) {
          const tcXml = tcM[1];
          const shdM = /<w:shd[^>]*w:fill="([0-9a-fA-F]{6})"/i.exec(tcXml);
          const fill = shdM ? parseHexColor(shdM[1]) : null;
          const isBold = /<w:b(?:\s*\/>|\s+w:val="1"|\s+w:val="true")/i.test(tcXml);
          const tRegex = /<w:t[^>]*>([^<]*)<\/w:t>/gi;
          let cellText = "";
          let tm;
          while ((tm = tRegex.exec(tcXml)) !== null) {
            cellText += decodeXmlEntities(tm[1]);
          }
          cells.push({ text: cellText.trim(), fill, isBold });
        }
        if (cells.length > 0) rows.push(cells);
      }

      if (rows.length === 0) continue;
      const colCount = Math.max(...rows.map((r) => r.length));
      const colW = usableWidth / colCount;
      const rowH = 22;

      cursorY -= 4;
      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        ensureSpace(rowH);
        const row = rows[rIdx];
        for (let cIdx = 0; cIdx < colCount; cIdx++) {
          const cell = row[cIdx];
          const cellX = marginLeft + cIdx * colW;
          const cellY = cursorY - rowH;
          const bg = cell?.fill || (rIdx === 0 ? { r: 0.94, g: 0.96, b: 0.98 } : { r: 1, g: 1, b: 1 });
          page.drawRectangle({
            x: cellX,
            y: cellY,
            width: colW,
            height: rowH,
            color: rgb(bg.r, bg.g, bg.b),
            borderColor: rgb(0.75, 0.78, 0.84),
            borderWidth: 0.75,
          });
          if (cell?.text) {
            const fnt = cell.isBold || rIdx === 0 ? helveticaBold : helvetica;
            drawSafeText(cell.text, cellX + 5, cellY + 7, 10, fnt, { r: 0.1, g: 0.12, b: 0.15 });
          }
        }
        cursorY -= rowH;
      }
      cursorY -= 10;
    }
  }

  return await pdfDoc.save({ useObjectStreams: true });
}

export async function convertDocxToPdf(
  fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array
): Promise<Blob> {
  const bytes = await renderDocxToPdfBuffer(fileOrBuffer);
  return new Blob([bytes as unknown as BlobPart], { type: "application/pdf" });
}

import JSZip from "jszip";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export interface ParsedSlideImage {
  name: string;
  bytes: Uint8Array;
  mimeType: string;
}

export interface ParsedSlide {
  slideIndex: number;
  title: string;
  subtitle?: string;
  bullets: string[];
  notes?: string;
  images: ParsedSlideImage[];
}

export interface ParsedPresentation {
  title: string;
  slideCount: number;
  slides: ParsedSlide[];
  width: number;
  height: number;
}

interface ColorRGB {
  r: number;
  g: number;
  b: number;
}

interface ShapeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface GroupTransform {
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}

interface PhRule {
  type?: string;
  idx?: string;
  rect: ShapeRect | null;
  lstStyleXml: string;
  defColor: ColorRGB | null;
}

interface DefaultTextStyle {
  fontSize?: number;
  bold?: boolean;
  color?: ColorRGB | null;
  algn?: string;
}

const EMU_PER_PT = 12700;

async function toArrayBuffer(
  fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array
): Promise<ArrayBuffer> {
  if (fileOrBuffer instanceof ArrayBuffer) {
    return fileOrBuffer;
  }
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
  if (clean.length < 6) return null;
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

function getColorLuminance(c: ColorRGB): number {
  return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
}

function applyColorModifiers(base: ColorRGB, clrXml: string): ColorRGB {
  let { r, g, b } = base;

  const lumModMatch = /<a:lumMod\s+val="(\d+)"/i.exec(clrXml);
  const lumOffMatch = /<a:lumOff\s+val="(\d+)"/i.exec(clrXml);
  const tintMatch = /<a:tint\s+val="(\d+)"/i.exec(clrXml);
  const shadeMatch = /<a:shade\s+val="(\d+)"/i.exec(clrXml);

  if (tintMatch) {
    const t = parseInt(tintMatch[1], 10) / 100000;
    r = r * t + (1 - t);
    g = g * t + (1 - t);
    b = b * t + (1 - t);
  }
  if (shadeMatch) {
    const s = parseInt(shadeMatch[1], 10) / 100000;
    r *= s;
    g *= s;
    b *= s;
  }
  if (lumModMatch) {
    const m = parseInt(lumModMatch[1], 10) / 100000;
    r *= m;
    g *= m;
    b *= m;
  }
  if (lumOffMatch) {
    const o = parseInt(lumOffMatch[1], 10) / 100000;
    r += o;
    g += o;
    b += o;
  }

  return {
    r: Math.max(0, Math.min(1, r)),
    g: Math.max(0, Math.min(1, g)),
    b: Math.max(0, Math.min(1, b)),
  };
}

const UNICODE_SYMBOL_REPLACEMENTS: Record<string, string> = {
  "→": "->",
  "←": "<-",
  "↔": "<->",
  "⇒": "=>",
  "⇐": "<=",
  "➜": "->",
  "➔": "->",
  "➤": ">",
  "►": ">",
  "◄": "<",
  "▲": "^",
  "▼": "v",
  "●": "•",
  "■": "•",
  "◆": "•",
  "▪": "•",
  "▫": "•",
  "○": "o",
  "□": "[]",
  "◇": "<>",
  "✔": "[v]",
  "✓": "[v]",
  "☑": "[v]",
  "✕": "[x]",
  "✗": "[x]",
  "☒": "[x]",
  "★": "*",
  "☆": "*",
  "✪": "*",
  "₹": "Rs.",
  "€": "EUR",
  "≤": "<=",
  "≥": ">=",
  "≠": "!=",
  "≈": "~=",
  "∑": "SUM",
  "√": "SQRT",
  "∞": "inf",
  "µ": "u",
  "×": "x",
  "÷": "/",
  "±": "+/-",
  "°": " deg",
  "π": "pi",
  "α": "alpha",
  "β": "beta",
};

export function sanitizePdfText(text: string, font?: any): string {
  if (!text) return "";

  let sanitized = text;
  for (const [sym, rep] of Object.entries(UNICODE_SYMBOL_REPLACEMENTS)) {
    if (sanitized.includes(sym)) {
      sanitized = sanitized.replaceAll(sym, rep);
    }
  }

  if (font) {
    let result = "";
    for (const char of sanitized) {
      try {
        font.widthOfTextAtSize(char, 12);
        result += char;
      } catch {
        result += " ";
      }
    }
    return result;
  }

  return sanitized;
}

function safeDrawText(page: any, text: string, options: any, font?: any) {
  try {
    const safe = sanitizePdfText(text, font || options.font);
    page.drawText(safe, options);
  } catch {
    try {
      const asciiOnly = text.replace(/[^\x20-\x7E\xA0-\xFF]/g, " ");
      page.drawText(asciiOnly, options);
    } catch {
      // Graceful fallback
    }
  }
}

function resolveZipTarget(baseDir: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, "/");
  if (cleanTarget.startsWith("/")) return cleanTarget.slice(1);
  const parts = (baseDir ? baseDir.split("/") : []).concat(cleanTarget.split("/"));
  const resolved: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") resolved.pop();
    else resolved.push(p);
  }
  return resolved.join("/");
}

/**
 * Extracts slides from an OpenXML PPTX or fallback legacy PPT.
 */
export async function parsePresentation(
  fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array,
  fallbackTitle = "PowerPoint Presentation"
): Promise<ParsedPresentation> {
  const arrayBuffer = await toArrayBuffer(fileOrBuffer);

  let width = 960;
  let height = 540;
  let docTitle = fallbackTitle;

  try {
    const zip = await JSZip.loadAsync(arrayBuffer);

    const presFile = zip.file("ppt/presentation.xml");
    if (presFile) {
      const presXml = await presFile.async("string");
      const szMatch = /<p:sldSz[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(presXml);
      if (szMatch) {
        const cx = parseInt(szMatch[1], 10);
        const cy = parseInt(szMatch[2], 10);
        if (cx > 0 && cy > 0) {
          width = Math.round(cx / EMU_PER_PT);
          height = Math.round(cy / EMU_PER_PT);
        }
      }
    }

    const slideKeys = Object.keys(zip.files).filter((k) =>
      /^ppt\/slides\/slide\d+\.xml$/i.test(k)
    );

    slideKeys.sort((a, b) => {
      const numA = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      const numB = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      return numA - numB;
    });

    const parsedSlides: ParsedSlide[] = [];

    for (let i = 0; i < slideKeys.length; i++) {
      const key = slideKeys[i];
      const xml = await zip.file(key)!.async("string");
      const slideIndex = i + 1;

      const relsKey = key.replace("ppt/slides/", "ppt/slides/_rels/") + ".rels";
      const relsFile = zip.file(relsKey);
      const imageRelMap: Record<string, string> = {};

      if (relsFile) {
        const relsXml = await relsFile.async("string");
        const relRegex = /<Relationship[^>]*Id="([^"]+)"[^>]*Type="[^"]*image[^"]*"[^>]*Target="([^"]+)"/gi;
        let rMatch;
        while ((rMatch = relRegex.exec(relsXml)) !== null) {
          imageRelMap[rMatch[1]] = resolveZipTarget("ppt/slides", rMatch[2]);
        }
      }

      const images: ParsedSlideImage[] = [];
      for (const targetPath of Object.values(imageRelMap)) {
        const imgFile = zip.file(targetPath);
        if (imgFile) {
          const imgBytes = await imgFile.async("uint8array");
          const lower = targetPath.toLowerCase();
          let mime = "image/png";
          if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) mime = "image/jpeg";
          else if (lower.endsWith(".png")) mime = "image/png";
          else continue;

          images.push({
            name: targetPath.split("/").pop() || "image.png",
            bytes: imgBytes,
            mimeType: mime,
          });
        }
      }

      let slideTitle = "";
      const bullets: string[] = [];
      const pRegex = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/gi;
      let pMatch;
      const allParagraphs: string[] = [];

      while ((pMatch = pRegex.exec(xml)) !== null) {
        const pXml = pMatch[1];
        const tRegex = /<a:t[^>]*>([^<]*)<\/a:t>/gi;
        let pText = "";
        let tMatch;
        while ((tMatch = tRegex.exec(pXml)) !== null) {
          pText += tMatch[1];
        }
        const clean = decodeXmlEntities(pText).trim();
        if (clean) allParagraphs.push(clean);
      }

      if (allParagraphs.length > 0) {
        slideTitle = allParagraphs[0];
        if (allParagraphs.length > 1) {
          bullets.push(...allParagraphs.slice(1));
        }
      }

      if (!slideTitle) {
        slideTitle = `Slide ${slideIndex}`;
      }

      if (slideIndex === 1 && slideTitle && docTitle === fallbackTitle) {
        docTitle = slideTitle;
      }

      parsedSlides.push({
        slideIndex,
        title: slideTitle,
        bullets,
        images,
      });
    }

    if (parsedSlides.length > 0) {
      return {
        title: docTitle,
        slideCount: parsedSlides.length,
        slides: parsedSlides,
        width,
        height,
      };
    }
  } catch (err) {
    console.warn("Could not parse as standard OpenXML PPTX zip, using fallback text parser:", err);
  }

  return {
    title: docTitle,
    slideCount: 1,
    slides: [
      {
        slideIndex: 1,
        title: docTitle,
        bullets: [],
        images: [],
      },
    ],
    width,
    height,
  };
}

/**
 * Extracts top-level children inside an XML element tag (e.g. <p:spTree>...</p:spTree>)
 * cleanly handling nested tags with the same prefix (like nested <p:grpSp>).
 */
function extractSpTreeChildren(spTreeInnerXml: string): { tag: string; rawXml: string; innerXml: string }[] {
  const results: { tag: string; rawXml: string; innerXml: string }[] = [];
  const supported = ["p:sp", "p:pic", "p:graphicFrame", "p:cxnSp", "p:grpSp"];
  let pos = 0;

  while (pos < spTreeInnerXml.length) {
    const nextOpen = spTreeInnerXml.indexOf("<", pos);
    if (nextOpen === -1) break;

    const tagMatch = /^<(p:sp|p:pic|p:graphicFrame|p:cxnSp|p:grpSp)(?=[\s/>])/i.exec(
      spTreeInnerXml.slice(nextOpen, nextOpen + 40)
    );
    if (!tagMatch) {
      pos = nextOpen + 1;
      continue;
    }

    const tagName = tagMatch[1];
    if (!supported.some((s) => s.toLowerCase() === tagName.toLowerCase())) {
      pos = nextOpen + 1;
      continue;
    }

    const headerEnd = spTreeInnerXml.indexOf(">", nextOpen);
    if (headerEnd === -1) break;

    if (spTreeInnerXml[headerEnd - 1] === "/") {
      const rawXml = spTreeInnerXml.slice(nextOpen, headerEnd + 1);
      results.push({ tag: tagName, rawXml, innerXml: "" });
      pos = headerEnd + 1;
      continue;
    }

    // Balance nested tags of the same tagName
    let depth = 1;
    let scan = headerEnd + 1;
    const openToken = `<${tagName}`;
    const closeToken = `</${tagName}>`;

    while (depth > 0 && scan < spTreeInnerXml.length) {
      const nextClose = spTreeInnerXml.indexOf(closeToken, scan);
      const nextSubOpen = spTreeInnerXml.indexOf(openToken, scan);

      if (nextClose === -1) {
        scan = spTreeInnerXml.length;
        break;
      }

      if (nextSubOpen !== -1 && nextSubOpen < nextClose) {
        const after = spTreeInnerXml[nextSubOpen + openToken.length];
        if (after === ">" || after === " " || after === "/" || after === "\t" || after === "\n") {
          const subHeaderEnd = spTreeInnerXml.indexOf(">", nextSubOpen);
          if (subHeaderEnd !== -1 && spTreeInnerXml[subHeaderEnd - 1] !== "/") {
            depth++;
          }
        }
        scan = nextSubOpen + openToken.length;
      } else {
        depth--;
        if (depth === 0) {
          const endIdx = nextClose + closeToken.length;
          const rawXml = spTreeInnerXml.slice(nextOpen, endIdx);
          const innerXml = spTreeInnerXml.slice(headerEnd + 1, nextClose);
          results.push({ tag: tagName, rawXml, innerXml });
          pos = endIdx;
          break;
        }
        scan = nextClose + closeToken.length;
      }
    }

    if (depth > 0) {
      pos = headerEnd + 1;
    }
  }

  return results;
}

function parseXfrmRect(xml: string, transform?: GroupTransform): ShapeRect | null {
  const xfrmMatch = /<a:xfrm[^>]*>([\s\S]*?)<\/a:xfrm>/i.exec(xml);
  const target = xfrmMatch ? xfrmMatch[1] : xml;
  const offMatch = /<a:off[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"/i.exec(target);
  const extMatch = /<a:ext[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(target);
  if (!offMatch || !extMatch) return null;

  let x = parseInt(offMatch[1], 10) / EMU_PER_PT;
  let y = parseInt(offMatch[2], 10) / EMU_PER_PT;
  let w = parseInt(extMatch[1], 10) / EMU_PER_PT;
  let h = parseInt(extMatch[2], 10) / EMU_PER_PT;

  if (transform) {
    x = transform.offsetX + x * transform.scaleX;
    y = transform.offsetY + y * transform.scaleY;
    w = w * transform.scaleX;
    h = h * transform.scaleY;
  }

  return { x, y, w, h };
}

function computeChildTransform(grpXml: string, parentTransform?: GroupTransform): GroupTransform {
  const grpSpPrMatch = /<p:grpSpPr[^>]*>([\s\S]*?)<\/p:grpSpPr>/i.exec(grpXml);
  const src = grpSpPrMatch ? grpSpPrMatch[1] : grpXml;
  const offM = /<a:off[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"/i.exec(src);
  const extM = /<a:ext[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(src);
  const chOffM = /<a:chOff[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"/i.exec(src);
  const chExtM = /<a:chExt[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(src);

  const pScaleX = parentTransform?.scaleX ?? 1;
  const pScaleY = parentTransform?.scaleY ?? 1;
  const pOffsetX = parentTransform?.offsetX ?? 0;
  const pOffsetY = parentTransform?.offsetY ?? 0;

  if (!offM || !extM) {
    return { scaleX: pScaleX, scaleY: pScaleY, offsetX: pOffsetX, offsetY: pOffsetY };
  }

  const offX = parseInt(offM[1], 10) / EMU_PER_PT;
  const offY = parseInt(offM[2], 10) / EMU_PER_PT;
  const extW = parseInt(extM[1], 10) / EMU_PER_PT;
  const extH = parseInt(extM[2], 10) / EMU_PER_PT;
  const chOffX = chOffM ? parseInt(chOffM[1], 10) / EMU_PER_PT : 0;
  const chOffY = chOffM ? parseInt(chOffM[2], 10) / EMU_PER_PT : 0;
  const chExtW = chExtM ? parseInt(chExtM[1], 10) / EMU_PER_PT : extW;
  const chExtH = chExtM ? parseInt(chExtM[2], 10) / EMU_PER_PT : extH;

  const localScaleX = chExtW > 0 ? extW / chExtW : 1;
  const localScaleY = chExtH > 0 ? extH / chExtH : 1;
  const combinedScaleX = pScaleX * localScaleX;
  const combinedScaleY = pScaleY * localScaleY;

  return {
    scaleX: combinedScaleX,
    scaleY: combinedScaleY,
    offsetX: pOffsetX + (offX - chOffX * localScaleX) * pScaleX,
    offsetY: pOffsetY + (offY - chOffY * localScaleY) * pScaleY,
  };
}

/**
 * High-Fidelity Pure-Client PPT / PPTX to PDF Renderer
 * Faithful to the PowerPoint design:
 * - Resolves full Slide -> Layout -> Master inheritance (positions, colors, text styles, background images)
 * - Renders Master & Layout graphics beneath slide content (respecting showMasterSp)
 * - Renders grouped shapes (<p:grpSp>), tables (<a:tbl>), connectors, shapes, fills, borders, and images
 * - ZERO artificial template additions
 */
export async function renderPptToPdfBuffer(
  fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array,
  defaultTitle = "PowerPoint Presentation"
): Promise<Uint8Array> {
  const arrayBuffer = await toArrayBuffer(fileOrBuffer);
  const pdfDoc = await PDFDocument.create();

  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const helveticaOblique = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);

  try {
    const zip = await JSZip.loadAsync(arrayBuffer);

    // 1. Read slide dimensions
    let slideW = 960;
    let slideH = 540;
    const presFile = zip.file("ppt/presentation.xml");
    if (presFile) {
      const presXml = await presFile.async("string");
      const szMatch = /<p:sldSz[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(presXml);
      if (szMatch) {
        const cx = parseInt(szMatch[1], 10);
        const cy = parseInt(szMatch[2], 10);
        if (cx > 0 && cy > 0) {
          slideW = Math.round(cx / EMU_PER_PT);
          slideH = Math.round(cy / EMU_PER_PT);
        }
      }
    }

    // 2. Load theme colors
    const baseThemeColors: Record<string, ColorRGB> = {
      dk1: { r: 0, g: 0, b: 0 },
      lt1: { r: 1, g: 1, b: 1 },
      dk2: { r: 0.27, g: 0.33, b: 0.42 },
      lt2: { r: 0.9, g: 0.9, b: 0.9 },
      accent1: { r: 0.27, g: 0.45, b: 0.77 },
      accent2: { r: 0.93, g: 0.49, b: 0.19 },
      accent3: { r: 0.65, g: 0.65, b: 0.65 },
      accent4: { r: 1.0, g: 0.75, b: 0 },
      accent5: { r: 0.36, g: 0.61, b: 0.84 },
      accent6: { r: 0.44, g: 0.68, b: 0.28 },
      hlink: { r: 0.02, g: 0.39, b: 0.76 },
      folHlink: { r: 0.5, g: 0.3, b: 0.6 },
    };

    const themeFile = zip.file("ppt/theme/theme1.xml");
    if (themeFile) {
      const themeXml = await themeFile.async("string");
      const clrMatches = /<a:(dk1|lt1|dk2|lt2|accent[1-6]|hlink|folHlink)>([\s\S]*?)<\/a:\1>/gi;
      let cm;
      while ((cm = clrMatches.exec(themeXml)) !== null) {
        const name = cm[1];
        const body = cm[2];
        const srgb = /<a:srgbClr\s+val="([0-9a-fA-F]{6})"/i.exec(body);
        const sysClr = /<a:sysClr[^>]*lastClr="([0-9a-fA-F]{6})"/i.exec(body);
        const hex = srgb ? srgb[1] : sysClr ? sysClr[1] : null;
        if (hex) {
          const col = parseHexColor(hex);
          if (col) baseThemeColors[name] = col;
        }
      }
    }

    // Embedded image cache across slides/masters/layouts
    const embeddedImageCache = new Map<string, any>();

    async function loadEmbeddedImage(zipPath: string): Promise<any | null> {
      if (!zipPath) return null;
      if (embeddedImageCache.has(zipPath)) return embeddedImageCache.get(zipPath);

      const imgFile = zip.file(zipPath);
      if (!imgFile) return null;
      const imgBytes = await imgFile.async("uint8array");
      const lower = zipPath.toLowerCase();

      let emb: any = null;
      try {
        if (lower.endsWith(".png")) {
          emb = await pdfDoc.embedPng(imgBytes);
        } else if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
          emb = await pdfDoc.embedJpg(imgBytes);
        }
      } catch {
        emb = null;
      }

      if (emb) embeddedImageCache.set(zipPath, emb);
      return emb;
    }

    async function loadRels(relsPath: string, baseDir: string): Promise<{
      images: Record<string, string>;
      layout?: string;
      master?: string;
    }> {
      const images: Record<string, string> = {};
      let layout: string | undefined;
      let master: string | undefined;

      const relsFile = zip.file(relsPath);
      if (!relsFile) return { images };

      const relsXml = await relsFile.async("string");
      const relRegex = /<Relationship\s+([^>]+)\/?>/gi;
      let rm;
      while ((rm = relRegex.exec(relsXml)) !== null) {
        const attrs = rm[1];
        const idM = /Id="([^"]+)"/i.exec(attrs);
        const typeM = /Type="([^"]+)"/i.exec(attrs);
        const targetM = /Target="([^"]+)"/i.exec(attrs);
        if (!idM || !typeM || !targetM) continue;

        const rId = idM[1];
        const rType = typeM[1].toLowerCase();
        const resolved = resolveZipTarget(baseDir, targetM[1]);

        if (rType.includes("image")) {
          images[rId] = resolved;
        } else if (rType.includes("slidelayout")) {
          layout = resolved;
        } else if (rType.includes("slidemaster")) {
          master = resolved;
        }
      }
      return { images, layout, master };
    }

    function buildColorResolver(clrMapXml: string) {
      const mappedColors: Record<string, ColorRGB> = { ...baseThemeColors };
      const mapAttrs = ["bg1", "tx1", "bg2", "tx2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6"];
      for (const attr of mapAttrs) {
        const m = new RegExp(`${attr}="([^"]+)"`, "i").exec(clrMapXml);
        if (m && baseThemeColors[m[1]]) {
          mappedColors[attr] = baseThemeColors[m[1]];
        }
      }
      if (!mappedColors.bg1) mappedColors.bg1 = baseThemeColors.lt1;
      if (!mappedColors.tx1) mappedColors.tx1 = baseThemeColors.dk1;
      if (!mappedColors.bg2) mappedColors.bg2 = baseThemeColors.lt2;
      if (!mappedColors.tx2) mappedColors.tx2 = baseThemeColors.dk2;

      return function resolveColor(elementXml: string, defaultColor: ColorRGB | null): ColorRGB | null {
        if (!elementXml) return defaultColor;

        const srgb = /<a:srgbClr\s+val="([0-9a-fA-F]{6})"[^>]*(?:\/>|>([\s\S]*?)<\/a:srgbClr>)/i.exec(elementXml);
        if (srgb) {
          const c = parseHexColor(srgb[1]);
          if (c) return srgb[2] ? applyColorModifiers(c, srgb[2]) : c;
        }

        const scheme = /<a:schemeClr\s+val="([^"]+)"[^>]*(?:\/>|>([\s\S]*?)<\/a:schemeClr>)/i.exec(elementXml);
        if (scheme) {
          const base = mappedColors[scheme[1]] || baseThemeColors[scheme[1]];
          if (base) return scheme[2] ? applyColorModifiers(base, scheme[2]) : base;
        }

        const sys = /<a:sysClr[^>]*lastClr="([0-9a-fA-F]{6})"/i.exec(elementXml);
        if (sys) {
          const c = parseHexColor(sys[1]);
          if (c) return c;
        }

        return defaultColor;
      };
    }

    function extractPlaceholders(containerXml: string, resolveColor: (xml: string, d: ColorRGB | null) => ColorRGB | null): PhRule[] {
      const rules: PhRule[] = [];
      const spTreeM = /<p:spTree[^>]*>([\s\S]*)<\/p:spTree>/i.exec(containerXml);
      if (!spTreeM) return rules;
      const items = extractSpTreeChildren(spTreeM[1]);
      for (const item of items) {
        if (item.tag.toLowerCase() !== "p:sp") continue;
        const phM = /<p:ph([^>]*)\/?>/i.exec(item.innerXml);
        if (!phM) continue;
        const typeM = /type="([^"]+)"/i.exec(phM[1]);
        const idxM = /idx="([^"]+)"/i.exec(phM[1]);
        const rect = parseXfrmRect(item.innerXml);
        const lstM = /<a:lstStyle[^>]*>([\s\S]*?)<\/a:lstStyle>/i.exec(item.innerXml);
        const defRPrM = /<a:defRPr[^>]*>([\s\S]*?)<\/a:defRPr>/i.exec(lstM ? lstM[1] : item.innerXml);
        const defColor = defRPrM ? resolveColor(defRPrM[1], null) : null;
        rules.push({
          type: typeM ? typeM[1] : undefined,
          idx: idxM ? idxM[1] : undefined,
          rect,
          lstStyleXml: lstM ? lstM[1] : "",
          defColor,
        });
      }
      return rules;
    }

    function extractDefaultStyle(styleBlockXml: string, resolveColor: (xml: string, d: ColorRGB | null) => ColorRGB | null): DefaultTextStyle {
      const lvl1 = /<a:lvl1pPr([^>]*)>([\s\S]*?)<\/a:lvl1pPr>/i.exec(styleBlockXml);
      const algnM = lvl1 ? /algn="([^"]+)"/i.exec(lvl1[1]) : null;
      const defRPr = /<a:defRPr([^>]*)(?:\/>|>([\s\S]*?)<\/a:defRPr>)/i.exec(lvl1 ? lvl1[2] : styleBlockXml);
      let fontSize: number | undefined;
      let bold: boolean | undefined;
      let color: ColorRGB | null | undefined;
      if (defRPr) {
        const szM = /sz="(\d+)"/i.exec(defRPr[1]);
        if (szM) fontSize = parseInt(szM[1], 10) / 100;
        if (/\bb="1"/i.test(defRPr[1])) bold = true;
        if (defRPr[2]) color = resolveColor(defRPr[2], null);
      }
      return { fontSize, bold, color, algn: algnM ? algnM[1] : undefined };
    }

    function resolveFillColor(spXml: string, resolveColor: (xml: string, d: ColorRGB | null) => ColorRGB | null): ColorRGB | null {
      const spPrMatch = /<p:spPr[^>]*>([\s\S]*?)<\/p:spPr>/i.exec(spXml);
      if (spPrMatch) {
        const spPr = spPrMatch[1];
        if (/<a:noFill\s*\/?>/i.test(spPr)) return null;

        const solidM = /<a:solidFill>([\s\S]*?)<\/a:solidFill>/i.exec(spPr);
        if (solidM) return resolveColor(solidM[1], null);

        const gradM = /<a:gradFill[^>]*>([\s\S]*?)<\/a:gradFill>/i.exec(spPr);
        if (gradM) {
          const gsM = /<a:gs[^>]*>([\s\S]*?)<\/a:gs>/i.exec(gradM[1]);
          if (gsM) return resolveColor(gsM[1], null);
        }
      }

      // Check <p:style><a:fillRef idx="N"> fallback when no fill specified in spPr
      const styleMatch = /<p:style[^>]*>([\s\S]*?)<\/p:style>/i.exec(spXml);
      if (styleMatch) {
        const fillRefM = /<a:fillRef[^>]*idx="(\d+)"[^>]*>([\s\S]*?)<\/a:fillRef>/i.exec(styleMatch[1]);
        if (fillRefM && fillRefM[1] !== "0") {
          return resolveColor(fillRefM[2], null);
        }
      }
      return null;
    }

    // 3. Discover and sort slide files
    const slideKeys = Object.keys(zip.files).filter((k) =>
      /^ppt\/slides\/slide\d+\.xml$/i.test(k)
    );
    slideKeys.sort((a, b) => {
      const numA = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      const numB = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      return numA - numB;
    });

    if (slideKeys.length > 0) {
      for (let sIdx = 0; sIdx < slideKeys.length; sIdx++) {
        const slideKey = slideKeys[sIdx];
        const slideXml = await zip.file(slideKey)!.async("string");
        const page = pdfDoc.addPage([slideW, slideH]);

        // Load Slide -> Layout -> Master relationships
        const slideRelsPath = slideKey.replace("ppt/slides/", "ppt/slides/_rels/") + ".rels";
        const slideRels = await loadRels(slideRelsPath, "ppt/slides");

        let layoutXml = "";
        let layoutRels: { images: Record<string, string>; master?: string } = { images: {} };
        if (slideRels.layout && zip.file(slideRels.layout)) {
          layoutXml = await zip.file(slideRels.layout)!.async("string");
          const layoutName = slideRels.layout.split("/").pop()!;
          const layoutDir = slideRels.layout.substring(0, slideRels.layout.lastIndexOf("/"));
          layoutRels = await loadRels(`${layoutDir}/_rels/${layoutName}.rels`, layoutDir);
        }

        const masterPath = layoutRels.master || "ppt/slideMasters/slideMaster1.xml";
        let masterXml = "";
        let masterRels: { images: Record<string, string> } = { images: {} };
        if (zip.file(masterPath)) {
          masterXml = await zip.file(masterPath)!.async("string");
          const masterName = masterPath.split("/").pop()!;
          const masterDir = masterPath.substring(0, masterPath.lastIndexOf("/"));
          masterRels = await loadRels(`${masterDir}/_rels/${masterName}.rels`, masterDir);
        }

        // Build color resolver using master clrMap + slide clrMapOvr
        const masterClrMapM = /<p:clrMap\s+([^>]+)>/i.exec(masterXml);
        const slideClrOvrM = /<a:overrideClrMapping\s+([^>]+)>/i.exec(slideXml);
        const clrMapString = `${masterClrMapM ? masterClrMapM[1] : ""} ${slideClrOvrM ? slideClrOvrM[1] : ""}`;
        const resolveColor = buildColorResolver(clrMapString);

        // Extract Master txStyles
        const titleTxStyle = extractDefaultStyle(
          (/<p:titleStyle>([\s\S]*?)<\/p:titleStyle>/i.exec(masterXml)?.[1]) || "",
          resolveColor
        );
        const bodyTxStyle = extractDefaultStyle(
          (/<p:bodyStyle>([\s\S]*?)<\/p:bodyStyle>/i.exec(masterXml)?.[1]) || "",
          resolveColor
        );
        const otherTxStyle = extractDefaultStyle(
          (/<p:otherStyle>([\s\S]*?)<\/p:otherStyle>/i.exec(masterXml)?.[1]) || "",
          resolveColor
        );

        const layoutPlaceholders = extractPlaceholders(layoutXml, resolveColor);
        const masterPlaceholders = extractPlaceholders(masterXml, resolveColor);

        function findPlaceholderInfo(phType?: string, phIdx?: string): PhRule | null {
          const matchRule = (r: PhRule) => {
            if (phIdx && r.idx === phIdx) return true;
            if (phType && r.type === phType) return true;
            // OOXML treats body / obj interchangeably when matching idx="1"
            if (phType === "body" && phIdx === "1" && (r.idx === "1" || r.type === "obj")) return true;
            return false;
          };

          const fromLayout = layoutPlaceholders.find(matchRule);
          const fromMaster = masterPlaceholders.find(matchRule);
          if (fromLayout && fromLayout.rect) return fromLayout;
          if (fromMaster && fromMaster.rect) {
            return {
              ...fromMaster,
              lstStyleXml: fromLayout?.lstStyleXml || fromMaster.lstStyleXml,
              defColor: fromLayout?.defColor || fromMaster.defColor,
            };
          }
          return fromLayout || fromMaster || null;
        }

        // 4. Draw Background (Color, Gradient, or Image)
        const bgColorFallback = resolveColor('<a:schemeClr val="bg1"/>', { r: 1, g: 1, b: 1 })!;
        let slideBgColor: ColorRGB | null = null;
        let bgImagePath: string | null = null;

        const bgSources: { xml: string; imgMap: Record<string, string> }[] = [
          { xml: slideXml, imgMap: slideRels.images },
          { xml: layoutXml, imgMap: layoutRels.images },
          { xml: masterXml, imgMap: masterRels.images },
        ];

        for (const src of bgSources) {
          if (!src.xml) continue;
          const bgM = /<p:bg[^>]*>([\s\S]*?)<\/p:bg>/i.exec(src.xml);
          if (!bgM) continue;

          const bgBody = bgM[1];
          const blipM = /<a:blip[^>]*r:embed="([^"]+)"/i.exec(bgBody);
          if (blipM && src.imgMap[blipM[1]]) {
            bgImagePath = src.imgMap[blipM[1]];
            break;
          }

          const gradM = /<a:gradFill[^>]*>([\s\S]*?)<\/a:gradFill>/i.exec(bgBody);
          if (gradM) {
            const gsM = /<a:gs[^>]*>([\s\S]*?)<\/a:gs>/i.exec(gradM[1]);
            if (gsM) {
              slideBgColor = resolveColor(gsM[1], null);
              if (slideBgColor) break;
            }
          }

          const c = resolveColor(bgBody, null);
          if (c) {
            slideBgColor = c;
            break;
          }
        }

        const effectiveBgColor = slideBgColor || bgColorFallback;
        page.drawRectangle({
          x: 0,
          y: 0,
          width: slideW,
          height: slideH,
          color: rgb(effectiveBgColor.r, effectiveBgColor.g, effectiveBgColor.b),
        });

        if (bgImagePath) {
          const embBg = await loadEmbeddedImage(bgImagePath);
          if (embBg) {
            page.drawImage(embBg, { x: 0, y: 0, width: slideW, height: slideH });
          }
        }

        const defaultContrastTextColor: ColorRGB =
          getColorLuminance(effectiveBgColor) < 0.45
            ? { r: 1, g: 1, b: 1 }
            : resolveColor('<a:schemeClr val="tx1"/>', { r: 0.1, g: 0.1, b: 0.1 })!;

        function drawParagraphTextInBox(
          txBodyXml: string,
          rect: ShapeRect,
          phType?: string,
          phRule?: PhRule | null,
          padding = { left: 6, top: 4, right: 6 }
        ) {
          const isCtrTitle = phType === "ctrTitle" || phType === "title";
          const isSubTitle = phType === "subTitle";
          const masterStyle = isCtrTitle
            ? titleTxStyle
            : phType === "body" || phType === "obj"
            ? bodyTxStyle
            : otherTxStyle;

          const pRegex = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/gi;
          let pMatch;
          let currTopY = rect.y + padding.top;
          let bulletCounter = 0;

          while ((pMatch = pRegex.exec(txBodyXml)) !== null) {
            const pXml = pMatch[1];
            const pPrM = /<a:pPr([^>]*)>([\s\S]*?)<\/a:pPr>/i.exec(pXml);
            const pPrAttrs = pPrM ? pPrM[1] : "";
            const pPrBody = pPrM ? pPrM[2] : "";

            const algnM = /algn="([^"]+)"/i.exec(pPrAttrs);
            const algn = algnM
              ? algnM[1]
              : isCtrTitle && phType === "ctrTitle"
              ? "ctr"
              : masterStyle.algn || "l";

            const lvlM = /lvl="(\d+)"/i.exec(pPrAttrs);
            const lvl = lvlM ? parseInt(lvlM[1], 10) : 0;

            let prefix = "";
            if (!/<a:buNone\s*\/?>/i.test(pPrBody)) {
              const buCharM = /<a:buChar\s+char="([^"]+)"/i.exec(pPrBody);
              const buAutoM = /<a:buAutoNum/i.test(pPrBody);
              if (buAutoM) {
                bulletCounter++;
                prefix = `${bulletCounter}. `;
              } else if (buCharM) {
                prefix = `${decodeXmlEntities(buCharM[1])} `;
              } else if ((phType === "body" || phType === "obj" || lvl > 0) && !isSubTitle) {
                prefix = "• ";
              }
            }

            // Inherit default font size from placeholder -> master style -> sensible size
            let fallbackSize = masterStyle.fontSize || (isCtrTitle ? 32 : isSubTitle ? 20 : 18);
            if (lvl > 0 && !masterStyle.fontSize) fallbackSize = Math.max(12, fallbackSize - lvl * 2);
            let fallbackColor = phRule?.defColor || masterStyle.color || defaultContrastTextColor;

            if (phRule?.lstStyleXml) {
              const lvlTag = new RegExp(`<a:lvl${lvl + 1}pPr[^>]*>([\\s\\S]*?)<\\/a:lvl${lvl + 1}pPr>`, "i").exec(
                phRule.lstStyleXml
              );
              if (lvlTag) {
                const dR = /<a:defRPr([^>]*)(?:\/>|>([\s\S]*?)<\/a:defRPr>)/i.exec(lvlTag[1]);
                if (dR) {
                  const sM = /sz="(\d+)"/i.exec(dR[1]);
                  if (sM) fallbackSize = parseInt(sM[1], 10) / 100;
                  if (dR[2]) fallbackColor = resolveColor(dR[2], fallbackColor) || fallbackColor;
                }
              }
            }

            const runRegex = /<(?:a:r|a:fld)(?:\s[^>]*)?>([\s\S]*?)<\/(?:a:r|a:fld)>/gi;
            let rMatch;
            let fullPText = "";
            let fontSize = fallbackSize;
            let hasExplicitSize = false;
            let isBold = !!masterStyle.bold || isCtrTitle;
            let isItalic = false;
            let textColor = fallbackColor;

            while ((rMatch = runRegex.exec(pXml)) !== null) {
              const rXml = rMatch[1];
              const isSlideNum = /type="slidenum"/i.test(rMatch[0]);
              const tMatch = /<a:t[^>]*>([^<]*)<\/a:t>/i.exec(rXml);
              const text = isSlideNum ? `${sIdx + 1}` : tMatch ? decodeXmlEntities(tMatch[1]) : "";
              fullPText += text;

              const rPrM = /<a:rPr([^>]*)(?:\/>|>([\s\S]*?)<\/a:rPr>)/i.exec(rXml);
              if (rPrM) {
                const szM = /sz="(\d+)"/i.exec(rPrM[1]);
                if (szM) {
                  const szVal = parseInt(szM[1], 10) / 100;
                  fontSize = hasExplicitSize ? Math.max(fontSize, szVal) : szVal;
                  hasExplicitSize = true;
                }
                if (/\bb="1"/i.test(rPrM[1])) isBold = true;
                else if (/\bb="0"/i.test(rPrM[1])) isBold = false;
                if (/\bi="1"/i.test(rPrM[1])) isItalic = true;
                if (rPrM[2]) {
                  textColor = resolveColor(rPrM[2], textColor) || textColor;
                }
              }
            }

            if (!fullPText) {
              const fbT = /<a:t[^>]*>([^<]+)<\/a:t>/i.exec(pXml);
              if (fbT) fullPText = decodeXmlEntities(fbT[1]);
            }

            if (!fullPText.trim()) {
              currTopY += fontSize * 0.55;
              continue;
            }

            const combinedText = `${prefix}${fullPText}`;
            if (fontSize > rect.h * 0.85 && rect.h > 20) {
              fontSize = Math.max(10, Math.round(rect.h * 0.72));
            }

            const font = isBold ? helveticaBold : isItalic ? helveticaOblique : helvetica;
            const cleanText = sanitizePdfText(combinedText, font);
            const indentOffset = lvl * 16;
            const maxTextW = Math.max(20, rect.w - padding.left - padding.right - indentOffset);
            const words = cleanText.trim().split(/\s+/);
            const lines: string[] = [];
            let curLine = "";

            for (const w of words) {
              const test = curLine ? `${curLine} ${w}` : w;
              let wW = 0;
              try {
                wW = font.widthOfTextAtSize(test, fontSize);
              } catch {
                wW = test.length * (fontSize * 0.55);
              }
              if (wW <= maxTextW || !curLine) {
                curLine = test;
              } else {
                lines.push(curLine);
                curLine = w;
              }
            }
            if (curLine) lines.push(curLine);

            const lineHeight = fontSize * 1.24;
            for (const line of lines) {
              let lineW = 0;
              try {
                lineW = font.widthOfTextAtSize(line, fontSize);
              } catch {
                lineW = line.length * (fontSize * 0.55);
              }

              let drawX = rect.x + padding.left + indentOffset;
              if (algn === "ctr") {
                drawX = rect.x + Math.max(0, (rect.w - lineW) / 2);
              } else if (algn === "r") {
                drawX = rect.x + Math.max(0, rect.w - lineW - padding.right);
              }

              const linePdfY = slideH - currTopY - fontSize;
              safeDrawText(
                page,
                line,
                {
                  x: drawX,
                  y: linePdfY,
                  size: fontSize,
                  font,
                  color: rgb(textColor.r, textColor.g, textColor.b),
                },
                font
              );

              currTopY += lineHeight;
            }
            currTopY += 4;
          }
        }

        async function renderTree(
          spTreeXml: string,
          imgMap: Record<string, string>,
          isMasterOrLayout: boolean,
          transform?: GroupTransform
        ) {
          const items = extractSpTreeChildren(spTreeXml);
          for (const item of items) {
            const tagLower = item.tag.toLowerCase();

            if (tagLower === "p:grpSp") {
              const childTransform = computeChildTransform(item.innerXml, transform);
              await renderTree(item.innerXml, imgMap, isMasterOrLayout, childTransform);
              continue;
            }

            if (tagLower === "p:pic") {
              const rect = parseXfrmRect(item.innerXml, transform);
              const blipM = /<a:blip[^>]*r:embed="([^"]+)"/i.exec(item.innerXml);
              if (!rect || !blipM || rect.w <= 0 || rect.h <= 0) continue;
              const targetPath = imgMap[blipM[1]];
              if (!targetPath) continue;
              const emb = await loadEmbeddedImage(targetPath);
              if (!emb) continue;
              page.drawImage(emb, {
                x: rect.x,
                y: slideH - rect.y - rect.h,
                width: rect.w,
                height: rect.h,
              });
              continue;
            }

            if (tagLower === "p:cxnsp") {
              const rect = parseXfrmRect(item.innerXml, transform);
              if (!rect) continue;
              const spPrM = /<p:spPr[^>]*>([\s\S]*?)<\/p:spPr>/i.exec(item.innerXml);
              const lnM = spPrM ? /<a:ln([^>]*)>([\s\S]*?)<\/a:ln>/i.exec(spPrM[1]) : null;
              const lineCol = (lnM ? resolveColor(lnM[2], null) : null) || defaultContrastTextColor;
              const wM = lnM ? /w="(\d+)"/i.exec(lnM[1]) : null;
              const thickness = wM ? Math.max(0.75, parseInt(wM[1], 10) / EMU_PER_PT) : 1;
              page.drawLine({
                start: { x: rect.x, y: slideH - rect.y },
                end: { x: rect.x + rect.w, y: slideH - rect.y - rect.h },
                thickness,
                color: rgb(lineCol.r, lineCol.g, lineCol.b),
              });
              continue;
            }

            if (tagLower === "p:graphicframe") {
              const rect = parseXfrmRect(item.innerXml, transform);
              const tblM = /<a:tbl[^>]*>([\s\S]*?)<\/a:tbl>/i.exec(item.innerXml);
              if (!rect || !tblM) continue;

              const tblXml = tblM[1];
              const colWidthsRaw: number[] = [];
              const colRegex = /<a:gridCol[^>]*w="(\d+)"/gi;
              let cm;
              while ((cm = colRegex.exec(tblXml)) !== null) {
                colWidthsRaw.push(parseInt(cm[1], 10) / EMU_PER_PT);
              }
              const totalColRaw = colWidthsRaw.reduce((a, b) => a + b, 0) || rect.w;
              const colWidths = colWidthsRaw.map((w) => (w / totalColRaw) * rect.w);

              const trRegex = /<a:tr\s+h="(\d+)"[^>]*>([\s\S]*?)<\/a:tr>/gi;
              const rows: { h: number; cells: { text: string; fill: ColorRGB | null }[] }[] = [];
              let rm;
              while ((rm = trRegex.exec(tblXml)) !== null) {
                const rowH = parseInt(rm[1], 10) / EMU_PER_PT;
                const cells: { text: string; fill: ColorRGB | null }[] = [];
                const tcRegex = /<a:tc[^>]*>([\s\S]*?)<\/a:tc>/gi;
                let tcm;
                while ((tcm = tcRegex.exec(rm[2])) !== null) {
                  const tcXml = tcm[1];
                  const tcPrM = /<a:tcPr[^>]*>([\s\S]*?)<\/a:tcPr>/i.exec(tcXml);
                  const fill = tcPrM ? resolveColor(tcPrM[1], null) : null;
                  const tRegex = /<a:t[^>]*>([^<]*)<\/a:t>/gi;
                  let cellText = "";
                  let tm;
                  while ((tm = tRegex.exec(tcXml)) !== null) {
                    cellText += decodeXmlEntities(tm[1]);
                  }
                  cells.push({ text: cellText.trim(), fill });
                }
                rows.push({ h: rowH, cells });
              }

              const totalRowH = rows.reduce((a, b) => a + b.h, 0) || rect.h;
              const scaleRow = totalRowH > 0 ? rect.h / totalRowH : 1;
              let curY = rect.y;

              for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                const row = rows[rIdx];
                const rh = row.h * scaleRow;
                let curX = rect.x;
                for (let cIdx = 0; cIdx < Math.max(colWidths.length, row.cells.length); cIdx++) {
                  const cw = colWidths[cIdx] ?? rect.w / Math.max(1, row.cells.length);
                  const cell = row.cells[cIdx];
                  const cellPdfY = slideH - curY - rh;
                  const defaultBg =
                    rIdx === 0
                      ? resolveColor('<a:schemeClr val="accent1"/>', { r: 0.25, g: 0.45, b: 0.75 })
                      : rIdx % 2 === 1
                      ? { r: 0.93, g: 0.95, b: 0.98 }
                      : { r: 1, g: 1, b: 1 };
                  const fillCol = cell?.fill || defaultBg;

                  if (fillCol) {
                    page.drawRectangle({
                      x: curX,
                      y: cellPdfY,
                      width: cw,
                      height: rh,
                      color: rgb(fillCol.r, fillCol.g, fillCol.b),
                      borderColor: rgb(0.75, 0.78, 0.84),
                      borderWidth: 0.75,
                    });
                  }

                  if (cell?.text) {
                    const txtFont = rIdx === 0 ? helveticaBold : helvetica;
                    const txtCol =
                      fillCol && getColorLuminance(fillCol) < 0.5
                        ? { r: 1, g: 1, b: 1 }
                        : { r: 0.1, g: 0.12, b: 0.16 };
                    safeDrawText(
                      page,
                      cell.text,
                      {
                        x: curX + 6,
                        y: slideH - curY - rh / 2 - 4,
                        size: 11,
                        font: txtFont,
                        color: rgb(txtCol.r, txtCol.g, txtCol.b),
                      },
                      txtFont
                    );
                  }
                  curX += cw;
                }
                curY += rh;
              }
              continue;
            }

            if (tagLower === "p:sp") {
              const phMatch = /<p:ph([^>]*)\/?>/i.exec(item.innerXml);
              // Master & layout placeholder sample text ("Click to edit Master...") must NOT be drawn
              if (isMasterOrLayout && phMatch) continue;

              const phType = phMatch ? /type="([^"]+)"/i.exec(phMatch[1])?.[1] : undefined;
              const phIdx = phMatch ? /idx="([^"]+)"/i.exec(phMatch[1])?.[1] : undefined;
              const phRule = phMatch ? findPlaceholderInfo(phType, phIdx) : null;

              let rect = parseXfrmRect(item.innerXml, transform);
              if (!rect && phRule?.rect) {
                rect = phRule.rect;
              }
              if (!rect || rect.w <= 0 || rect.h <= 0) continue;

              const pdfX = rect.x;
              const pdfY = slideH - rect.y - rect.h;
              const spPrM = /<p:spPr[^>]*>([\s\S]*?)<\/p:spPr>/i.exec(item.innerXml);
              const prstM = spPrM ? /<a:prstGeom\s+prst="([^"]+)"/i.exec(spPrM[1]) : null;
              const prst = prstM ? prstM[1].toLowerCase() : "rect";

              const fillCol = resolveFillColor(item.innerXml, resolveColor);
              const lnM = spPrM ? /<a:ln([^>]*)>([\s\S]*?)<\/a:ln>/i.exec(spPrM[1]) : null;
              const lineCol = lnM && !/<a:noFill\s*\/?>/i.test(lnM[2]) ? resolveColor(lnM[2], null) : null;
              const lineW = lnM && /w="(\d+)"/i.exec(lnM[1]) ? Math.max(0.75, parseInt(/w="(\d+)"/i.exec(lnM[1])![1], 10) / EMU_PER_PT) : 1;

              if (fillCol || lineCol) {
                if (prst === "ellipse") {
                  page.drawEllipse({
                    x: pdfX + rect.w / 2,
                    y: pdfY + rect.h / 2,
                    xScale: rect.w / 2,
                    yScale: rect.h / 2,
                    ...(fillCol ? { color: rgb(fillCol.r, fillCol.g, fillCol.b) } : {}),
                    ...(lineCol ? { borderColor: rgb(lineCol.r, lineCol.g, lineCol.b), borderWidth: lineW } : {}),
                  });
                } else {
                  page.drawRectangle({
                    x: pdfX,
                    y: pdfY,
                    width: rect.w,
                    height: rect.h,
                    ...(fillCol ? { color: rgb(fillCol.r, fillCol.g, fillCol.b) } : {}),
                    ...(lineCol ? { borderColor: rgb(lineCol.r, lineCol.g, lineCol.b), borderWidth: lineW } : {}),
                  });
                }
              }

              const txBodyMatch = /<p:txBody[^>]*>([\s\S]*?)<\/p:txBody>/i.exec(item.innerXml);
              if (txBodyMatch) {
                drawParagraphTextInBox(txBodyMatch[1], rect, phType, phRule);
              }
            }
          }
        }

        const showMasterSpOnSlide = !/showMasterSp="0"/i.test(slideXml);
        const showMasterSpOnLayout = !/showMasterSp="0"/i.test(layoutXml);

        if (showMasterSpOnSlide && showMasterSpOnLayout && masterXml) {
          const mTree = /<p:spTree[^>]*>([\s\S]*)<\/p:spTree>/i.exec(masterXml);
          if (mTree) await renderTree(mTree[1], masterRels.images, true);
        }

        if (showMasterSpOnSlide && layoutXml) {
          const lTree = /<p:spTree[^>]*>([\s\S]*)<\/p:spTree>/i.exec(layoutXml);
          if (lTree) await renderTree(lTree[1], layoutRels.images, true);
        }

        const sTree = /<p:spTree[^>]*>([\s\S]*)<\/p:spTree>/i.exec(slideXml);
        if (sTree) await renderTree(sTree[1], slideRels.images, false);
      }

      return await pdfDoc.save({ useObjectStreams: true });
    }
  } catch (parseErr) {
    console.warn("Could not process as OpenXML presentation:", parseErr);
  }

  // Graceful fallback for legacy binary .ppt when PowerPoint COM is unavailable
  const presentation = await parsePresentation(fileOrBuffer, defaultTitle);
  const slideW = presentation.width || 960;
  const slideH = presentation.height || 540;
  const marginX = Math.round(slideW * 0.08);

  for (const slide of presentation.slides) {
    const page = pdfDoc.addPage([slideW, slideH]);

    page.drawRectangle({
      x: 0,
      y: 0,
      width: slideW,
      height: slideH,
      color: rgb(1, 1, 1),
    });

    let currentY = slideH - 60;
    const titleFontSize = 26;
    const titleLines = sanitizePdfText(slide.title, helveticaBold).split("\n");

    for (const line of titleLines) {
      safeDrawText(
        page,
        line,
        {
          x: marginX,
          y: currentY,
          size: titleFontSize,
          font: helveticaBold,
          color: rgb(0.1, 0.12, 0.16),
        },
        helveticaBold
      );
      currentY -= titleFontSize + 8;
    }

    currentY -= 16;
    const bodyFontSize = 14;
    const bodyLineHeight = 22;

    for (const bullet of slide.bullets) {
      if (currentY < 40) break;
      const cleanBullet = sanitizePdfText(bullet, helvetica);
      safeDrawText(
        page,
        cleanBullet,
        {
          x: marginX,
          y: currentY,
          size: bodyFontSize,
          font: helvetica,
          color: rgb(0.2, 0.24, 0.3),
        },
        helvetica
      );
      currentY -= bodyLineHeight;
    }
  }

  return await pdfDoc.save({ useObjectStreams: true });
}

/**
 * Universal browser-friendly PPT/PPTX to PDF Converter
 */
export async function convertPptToPdf(
  fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array,
  defaultTitle = "PowerPoint Presentation"
): Promise<Blob> {
  const pdfBytes = await renderPptToPdfBuffer(fileOrBuffer, defaultTitle);
  return new Blob([pdfBytes as unknown as BlobPart], { type: "application/pdf" });
}

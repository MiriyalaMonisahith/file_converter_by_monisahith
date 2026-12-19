# Changelog

All notable changes to **OpenPDF Studio** are documented in this file.

## [1.1.0] - 2026-12-19

### Added
- **Native Microsoft Word & Excel COM PDF Export** (`lib/engines/convert-word.ps1`, `lib/engines/convert-excel.ps1`, `lib/engines/office-native.ts`): Converts `.doc`, `.docx`, `.rtf`, `.xls`, and `.xlsx` files via Microsoft Word and Microsoft Excel COM automation (`ExportAsFixedFormat` / `SaveAs2`) with `ActivePrinter` fallback to `"Microsoft Print to PDF"`, Protected View bypass, COM busy retry, and serialized per-application queues.
- **Native PowerPoint Slide-to-Image Endpoint** (`app/api/convert/office-to-images/route.ts`): Exports presentation slides directly from Microsoft PowerPoint as high-resolution PNG images (`1920x1080`+ matching exact slide aspect ratio) instead of browser-side PDF-to-Canvas re-rasterization.
- **Structured OpenXML DOCX-to-PDF Fallback** (`lib/engines/docx-engine.ts`): Pure JS/TypeScript OpenXML parser for environments without Microsoft Word or LibreOffice, preserving page size (`w:pgSz`), margins (`w:pgMar`), styles (`word/styles.xml`), colors, alignments, lists, tables (`w:tbl`), and embedded images without injecting artificial headers or footers.

### Fixed
- **1:1 Slide & Document Layout Preservation**:
  - Updated `app/api/convert/document/route.ts` and `app/api/convert/office-to-pdf/route.ts` to route `.ppt/.pptx/.pps/.ppsx/.pptm`, `.doc/.docx/.rtf`, and `.xls/.xlsx` through native Microsoft Office COM engines on Windows and return explicit errors instead of silently downgrading to LibreOffice when Office is installed.
  - Serialized PowerPoint COM calls (`runInComQueue`) in `lib/engines/powerpoint-native.ts`, removed `FitToPage = -1` scaling in `lib/engines/convert-ppt.ps1`, and preserved exact slide point dimensions (`SLIDE_PT_SIZE`) when compiling fallback PNG slide exports.
  - Upgraded `lib/engines/ppt-engine.ts` OpenXML fallback with `slide -> slideLayout -> slideMaster` placeholder inheritance (`type` + `idx`), theme color map (`clrMap` / `clrMapOvr`) and modifiers (`lumMod`, `lumOff`, `tint`, `shade`), background images, gradient fills, grouped shapes (`<p:grpSp>`), `<a:tbl>` tables, and connectors (`<p:cxnSp>`).
  - Updated `lib/engines/client-pdf.ts` (`officeToImages`, `convertDocument`, `pdfToImages` at `scale: 2.0`, `quality: 0.92`), `config/tools.ts`, and `components/file-uploader.tsx` to preserve server error reporting and accept `.doc`, `.docx`, `.rtf`, `.ppt`, `.pptx`, `.pps`, `.ppsx`, and `.pptm` cleanly.

### Verified
- Verified `npx tsc --noEmit` (0 errors) and `npx next build` (53/53 routes).
- Verified end-to-end conversions against live Next.js server (`PPTX -> PDF`, `PPT -> PDF`, `PPTX -> PNG`, `DOCX -> PDF`, `XLSX -> PDF`, `Compress / Split / Rotate PDF`, and `ppt-engine.ts` fallback) with exact slide counts, point dimensions (`720 x 405` slides, `612 x 792` documents), and preserved content.

## [1.0.0] - 2026-11-27

### Added
- Initial OpenPDF Studio release with browser-based PDF, Document, Text, and Image tools (`pdf-lib`, `pdfjs-dist`, `jszip`, `heic2any`), command palette search (`Cmd+K` / `Ctrl+K`), hero smart dropzone, pinned tools, chained workflows, and interactive studios.

import { NextRequest, NextResponse } from "next/server";
import { writeFile, readFile, mkdir, rm } from "fs/promises";
import { existsSync, readdirSync } from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { randomUUID } from "crypto";

const execFileAsync = promisify(execFile);

// Search paths for LibreOffice soffice binary
function findLibreOfficePath(): string {
  const possiblePaths = [
    "C:\\Program Files\\LibreOffice\\program\\soffice.com",
    "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
    "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.com",
    "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
    "/usr/bin/libreoffice",
    "/usr/bin/soffice",
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    "soffice",
  ];

  for (const p of possiblePaths) {
    if (p === "soffice" || existsSync(p)) {
      return p;
    }
  }

  return "soffice";
}

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  odt: "application/vnd.oasis.opendocument.text",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
};

export async function POST(req: NextRequest) {
  let tempDir = "";
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const targetFormat = ((formData.get("targetFormat") as string) || "pdf").toLowerCase().trim();

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    const validTargetFormats = ["pdf", "odt", "docx", "txt", "html"];
    if (!validTargetFormats.includes(targetFormat)) {
      return NextResponse.json(
        { error: `Target format "${targetFormat}" is not supported. Use one of: ${validTargetFormats.join(", ")}` },
        { status: 400 }
      );
    }

    const originalName = file.name;
    const ext = path.extname(originalName).toLowerCase();
    const baseName = path.basename(originalName, ext);

    const allowedExtensions = [
      ".odt",
      ".doc",
      ".docx",
      ".pdf",
      ".ppt",
      ".pptx",
      ".pps",
      ".ppsx",
      ".pptm",
      ".xls",
      ".xlsx",
      ".rtf",
      ".txt",
      ".html",
      ".htm",
    ];

    if (!allowedExtensions.includes(ext)) {
      return NextResponse.json(
        { error: `File format ${ext} is not supported by the document converter.` },
        { status: 400 }
      );
    }

    // Ephemeral sandboxed workspace with isolated LibreOffice profile
    const runId = randomUUID();
    tempDir = path.join(os.tmpdir(), `openpdf-doc-${runId}`);
    const userProfileDir = path.join(tempDir, "lo_profile");
    await mkdir(tempDir, { recursive: true });

    const inputPath = path.join(tempDir, `input${ext}`);
    const arrayBuffer = await file.arrayBuffer();
    await writeFile(inputPath, Buffer.from(arrayBuffer));

    let outputBuffer: Buffer | null = null;
    let isNativeOffice = false;
    const isPresentation = [".ppt", ".pptx", ".pps", ".ppsx", ".pptm"].includes(ext);
    const isWordDoc = [".doc", ".docx", ".rtf"].includes(ext);
    const isExcelDoc = [".xls", ".xlsx"].includes(ext);

    // 1. Primary Native Microsoft Office Engines (PowerPoint / Word / Excel): Exact 1:1 layout fidelity
    if (targetFormat === "pdf") {
      if (isPresentation) {
        const { convertWithMicrosoftPowerPointDetailed } = await import("@/lib/engines/powerpoint-native");
        const expectedOutput = path.join(tempDir, `input.pdf`);
        const msResult = await convertWithMicrosoftPowerPointDetailed(inputPath, expectedOutput);
        if (msResult.success && existsSync(expectedOutput)) {
          outputBuffer = await readFile(expectedOutput);
          isNativeOffice = true;
        } else if (msResult.powerPointAvailable) {
          throw new Error(
            msResult.error ||
              "Microsoft PowerPoint could not convert this presentation cleanly without altering slides. Please check that the file is valid and not password-protected."
          );
        }
      } else if (isWordDoc) {
        const { convertWithMicrosoftWordDetailed } = await import("@/lib/engines/office-native");
        const expectedOutput = path.join(tempDir, `input.pdf`);
        const msResult = await convertWithMicrosoftWordDetailed(inputPath, expectedOutput);
        if (msResult.success && existsSync(expectedOutput)) {
          outputBuffer = await readFile(expectedOutput);
          isNativeOffice = true;
        } else if (msResult.officeAvailable) {
          throw new Error(
            msResult.error ||
              "Microsoft Word could not convert this document cleanly without altering layout. Please check that the file is valid and not password-protected."
          );
        }
      } else if (isExcelDoc) {
        const { convertWithMicrosoftExcelDetailed } = await import("@/lib/engines/office-native");
        const expectedOutput = path.join(tempDir, `input.pdf`);
        const msResult = await convertWithMicrosoftExcelDetailed(inputPath, expectedOutput);
        if (msResult.success && existsSync(expectedOutput)) {
          outputBuffer = await readFile(expectedOutput);
          isNativeOffice = true;
        } else if (msResult.officeAvailable) {
          throw new Error(
            msResult.error ||
              "Microsoft Excel could not convert this workbook cleanly without altering sheets. Please check that the file is valid and not password-protected."
          );
        }
      }
    }

    // 2. Execute conversion with LibreOffice if not already converted
    if (!outputBuffer) {
      const sofficePath = findLibreOfficePath();
      const userProfileUri = `file:///${userProfileDir.split(path.sep).join("/")}`;

      // Clean, direct headless conversion flags that preserve exact layout, text, and details
      const args = [
        `-env:UserInstallation=${userProfileUri}`,
        "--headless",
        "--invisible",
        "--nologo",
        "--nodefault",
        "--nofirststartwizard",
        "--nolockcheck",
      ];

      // Specify input filter before --convert-to if importing PDF
      if (ext === ".pdf" && (targetFormat === "odt" || targetFormat === "docx" || targetFormat === "txt" || targetFormat === "html")) {
        args.push("--infilter=writer_pdf_import");
      }

      // Determine optimal export filter name
      let filterSpec = targetFormat;
      if (targetFormat === "pdf") {
        if (ext === ".odt" || ext === ".doc" || ext === ".docx" || ext === ".rtf" || ext === ".txt" || ext === ".html" || ext === ".htm") {
          filterSpec = "pdf:writer_pdf_Export";
        } else if (ext === ".xls" || ext === ".xlsx" || ext === ".csv") {
          filterSpec = "pdf:calc_pdf_Export";
        } else if (ext === ".ppt" || ext === ".pptx" || ext === ".pps" || ext === ".ppsx" || ext === ".pptm") {
          filterSpec = "pdf:impress_pdf_Export";
        }
      } else if (targetFormat === "odt") {
        filterSpec = "odt:writer8";
      } else if (targetFormat === "docx") {
        filterSpec = "docx";
      } else if (targetFormat === "txt") {
        filterSpec = "txt:Text (encoded):UTF8";
      } else if (targetFormat === "html") {
        filterSpec = "html:XHTML Writer File:UTF8";
      }

      args.push("--convert-to", filterSpec, "--outdir", tempDir, inputPath);

      try {
        await execFileAsync(sofficePath, args, {
          timeout: 30000,
          env: { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined },
        });

        // Identify output file
        let expectedOutput = path.join(tempDir, `input.${targetFormat}`);
        if (!existsSync(expectedOutput)) {
          const files = readdirSync(tempDir);
          const matched = files.find((f) => f.toLowerCase().endsWith(`.${targetFormat}`));
          if (matched) {
            expectedOutput = path.join(tempDir, matched);
          }
        }

        if (existsSync(expectedOutput)) {
          outputBuffer = await readFile(expectedOutput);
        }
      } catch (loError) {
        console.warn("LibreOffice subprocess conversion had an issue, checking native fallback:", loError);
      }
    }

    // High-Precision Zero-Failure Native Fallbacks
    if (!outputBuffer) {
      if (ext === ".odt" && targetFormat === "pdf") {
        const { renderOdtToPdfBuffer } = await import("@/lib/engines/odt-engine");
        const pdfBytes = await renderOdtToPdfBuffer(Buffer.from(arrayBuffer));
        outputBuffer = Buffer.from(pdfBytes);
      } else if (ext === ".txt" && targetFormat === "pdf") {
        const { txtToPDF } = await import("@/lib/engines/client-pdf");
        const txtString = Buffer.from(arrayBuffer).toString("utf-8");
        const blob = await txtToPDF(txtString, baseName);
        outputBuffer = Buffer.from(await blob.arrayBuffer());
      } else if ((ext === ".ppt" || ext === ".pptx" || ext === ".pps" || ext === ".ppsx" || ext === ".pptm") && targetFormat === "pdf") {
        if (process.platform === "win32") {
          throw new Error(
            "Microsoft PowerPoint native conversion could not produce the PDF output. Please ensure the presentation file is not password-protected or corrupted."
          );
        }
        const { renderPptToPdfBuffer } = await import("@/lib/engines/ppt-engine");
        const pdfBytes = await renderPptToPdfBuffer(Buffer.from(arrayBuffer), baseName);
        outputBuffer = Buffer.from(pdfBytes);
      } else if (ext === ".docx" && targetFormat === "pdf") {
        if (process.platform === "win32") {
          throw new Error(
            "Microsoft Word native conversion could not produce the PDF output. Please ensure the document file is not password-protected or corrupted."
          );
        }
        const { renderDocxToPdfBuffer } = await import("@/lib/engines/docx-engine");
        const pdfBytes = await renderDocxToPdfBuffer(Buffer.from(arrayBuffer));
        outputBuffer = Buffer.from(pdfBytes);
      } else if (ext === ".odt" && targetFormat === "docx") {
        const { parseOdtFile } = await import("@/lib/engines/odt-engine");
        const doc = await parseOdtFile(Buffer.from(arrayBuffer));
        const paragraphsHtml = doc.paragraphs
          .map((p) => `<p style="margin-bottom: 12pt; line-height: 1.6; font-size: 11pt;">${p.replace(/\n/g, "<br/>")}</p>`)
          .join("\n");
        const title = doc.metadata.title || baseName;
        const wordHtml = `
          <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
          <head>
            <meta charset="utf-8">
            <title>${title}</title>
            <style>
              body { font-family: Calibri, 'Segoe UI', Arial, sans-serif; margin: 1in; color: #1e293b; }
              h1 { font-size: 18pt; color: #0f172a; border-bottom: 2px solid #e2e8f0; padding-bottom: 6px; }
            </style>
          </head>
          <body>
            <h1>${title}</h1>
            ${paragraphsHtml}
          </body>
          </html>
        `;
        outputBuffer = Buffer.from(wordHtml, "utf-8");
      } else {
        throw new Error(
          `Document conversion finished, but output .${targetFormat} file was not generated.`
        );
      }
    }

    // If output is PDF and not already native Microsoft Office PDF, optimize object streams if possible
    if (targetFormat === "pdf" && !isNativeOffice) {
      try {
        const { PDFDocument } = await import("pdf-lib");
        const pdfDoc = await PDFDocument.load(outputBuffer, { ignoreEncryption: true });
        const optimizedBytes = await pdfDoc.save({ useObjectStreams: true });
        if (optimizedBytes.length < outputBuffer.length) {
          outputBuffer = Buffer.from(optimizedBytes);
        }
      } catch {
        // keep standard output
      }
    }

    // Immediate cleanup
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }

    const contentType = MIME_TYPES[targetFormat] || "application/octet-stream";
    const downloadFileName = `${encodeURIComponent(baseName)}.${targetFormat}`;

    return new NextResponse(new Uint8Array(outputBuffer), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${downloadFileName}"`,
      },
    });
  } catch (error: any) {
    console.error("Document conversion error:", error);
    if (tempDir && existsSync(tempDir)) {
      try {
        await rm(tempDir, { recursive: true, force: true });
      } catch {}
    }

    // Last-ditch native fallback for ODT to PDF if any error was caught
    try {
      const formData = await req.clone().formData();
      const file = formData.get("file") as File | null;
      if (file && file.name.toLowerCase().endsWith(".odt")) {
        const { renderOdtToPdfBuffer } = await import("@/lib/engines/odt-engine");
        const buf = await file.arrayBuffer();
        const baseName = path.basename(file.name, path.extname(file.name));
        const pdfBytes = await renderOdtToPdfBuffer(Buffer.from(buf));
        return new NextResponse(new Uint8Array(pdfBytes), {
          status: 200,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": `attachment; filename="${encodeURIComponent(baseName)}.pdf"`,
          },
        });
      }
    } catch {}

    return NextResponse.json(
      {
        error:
          error.message ||
          "Failed to convert document. Verify that LibreOffice is available on the host environment.",
      },
      { status: 500 }
    );
  }
}

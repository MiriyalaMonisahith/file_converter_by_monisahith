import { NextRequest, NextResponse } from "next/server";
import { writeFile, readFile, unlink, mkdir } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { randomUUID } from "crypto";

const execFileAsync = promisify(execFile);

// Search paths for LibreOffice soffice binary on Windows, Linux, and Mac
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

export async function POST(req: NextRequest) {
  let tempDir = "";
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    const originalName = file.name;
    const ext = path.extname(originalName).toLowerCase();
    const baseName = path.basename(originalName, ext);

    const allowedExtensions = [".ppt", ".pptx", ".pps", ".ppsx", ".pptm", ".doc", ".docx", ".xls", ".xlsx", ".odt", ".rtf", ".txt"];
    if (!allowedExtensions.includes(ext)) {
      return NextResponse.json(
        { error: `File format ${ext} is not supported by the document converter.` },
        { status: 400 }
      );
    }

    // Create an isolated ephemeral directory in OS temp
    const runId = randomUUID();
    tempDir = path.join(os.tmpdir(), `openpdf-office-${runId}`);
    const userProfileDir = path.join(tempDir, "lo_profile");
    await mkdir(tempDir, { recursive: true });

    const inputPath = path.join(tempDir, `input${ext}`);
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    await writeFile(inputPath, buffer);

    let pdfBuffer: Buffer | null = null;
    const isPresentation = [".ppt", ".pptx", ".pps", ".ppsx", ".pptm"].includes(ext);
    const isWordDoc = [".doc", ".docx", ".rtf"].includes(ext);
    const isExcelDoc = [".xls", ".xlsx"].includes(ext);

    // 1. Primary Native Microsoft Office Engines: Exact 1:1 layout fidelity
    if (isPresentation) {
      const { convertWithMicrosoftPowerPointDetailed } = await import("@/lib/engines/powerpoint-native");
      const expectedPdf = path.join(tempDir, "input.pdf");
      const msResult = await convertWithMicrosoftPowerPointDetailed(inputPath, expectedPdf);
      if (msResult.success && existsSync(expectedPdf)) {
        pdfBuffer = await readFile(expectedPdf);
      } else if (msResult.powerPointAvailable) {
        throw new Error(
          msResult.error ||
            "Microsoft PowerPoint could not convert this presentation cleanly without altering slides. Please check that the file is valid and not password-protected."
        );
      }
    } else if (isWordDoc) {
      const { convertWithMicrosoftWordDetailed } = await import("@/lib/engines/office-native");
      const expectedPdf = path.join(tempDir, "input.pdf");
      const msResult = await convertWithMicrosoftWordDetailed(inputPath, expectedPdf);
      if (msResult.success && existsSync(expectedPdf)) {
        pdfBuffer = await readFile(expectedPdf);
      } else if (msResult.officeAvailable) {
        throw new Error(
          msResult.error ||
            "Microsoft Word could not convert this document cleanly without altering layout. Please check that the file is valid and not password-protected."
        );
      }
    } else if (isExcelDoc) {
      const { convertWithMicrosoftExcelDetailed } = await import("@/lib/engines/office-native");
      const expectedPdf = path.join(tempDir, "input.pdf");
      const msResult = await convertWithMicrosoftExcelDetailed(inputPath, expectedPdf);
      if (msResult.success && existsSync(expectedPdf)) {
        pdfBuffer = await readFile(expectedPdf);
      } else if (msResult.officeAvailable) {
        throw new Error(
          msResult.error ||
            "Microsoft Excel could not convert this workbook cleanly without altering sheets. Please check that the file is valid and not password-protected."
        );
      }
    }

    // 2. Execute conversion with LibreOffice if not already converted
    if (!pdfBuffer) {
      const sofficePath = findLibreOfficePath();
      const userProfileUri = `file:///${userProfileDir.split(path.sep).join("/")}`;

      // Execute direct LibreOffice headless conversion preserving exact document text and details
      let convertFilter = "pdf";
      if (ext === ".odt" || ext === ".doc" || ext === ".docx" || ext === ".rtf" || ext === ".txt") {
        convertFilter = "pdf:writer_pdf_Export";
      } else if (ext === ".xls" || ext === ".xlsx") {
        convertFilter = "pdf:calc_pdf_Export";
      } else if (ext === ".ppt" || ext === ".pptx" || ext === ".pps" || ext === ".ppsx" || ext === ".pptm") {
        convertFilter = "pdf:impress_pdf_Export";
      }

      const args = [
        `-env:UserInstallation=${userProfileUri}`,
        "--headless",
        "--invisible",
        "--nologo",
        "--nodefault",
        "--nofirststartwizard",
        "--nolockcheck",
        "--convert-to",
        convertFilter,
        "--outdir",
        tempDir,
        inputPath,
      ];

      try {
        await execFileAsync(sofficePath, args, {
          timeout: 30000,
          env: { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined },
        });

        // Converted PDF will have the same basename as input, but with .pdf
        let outputPath = path.join(tempDir, "input.pdf");
        if (!existsSync(outputPath)) {
          const { readdirSync } = await import("fs");
          const files = readdirSync(tempDir);
          const matched = files.find((f) => f.toLowerCase().endsWith(".pdf"));
          if (matched) {
            outputPath = path.join(tempDir, matched);
          }
        }

        if (existsSync(outputPath)) {
          pdfBuffer = await readFile(outputPath);
        }
      } catch (loErr) {
        console.warn("LibreOffice direct office-to-pdf subprocess had an issue:", loErr);
      }
    }

    // Zero-failure fallback for text and ODT formats
    if (!pdfBuffer) {
      if (ext === ".odt") {
        const { renderOdtToPdfBuffer } = await import("@/lib/engines/odt-engine");
        const pdfBytes = await renderOdtToPdfBuffer(buffer);
        pdfBuffer = Buffer.from(pdfBytes);
      } else if (ext === ".txt") {
        const { txtToPDF } = await import("@/lib/engines/client-pdf");
        const blob = await txtToPDF(buffer.toString("utf-8"), baseName);
        pdfBuffer = Buffer.from(await blob.arrayBuffer());
      } else if (ext === ".ppt" || ext === ".pptx" || ext === ".pps" || ext === ".ppsx" || ext === ".pptm") {
        if (process.platform === "win32") {
          throw new Error(
            "Microsoft PowerPoint native conversion could not produce the PDF output. Please ensure the presentation file is not password-protected or corrupted."
          );
        }
        const { renderPptToPdfBuffer } = await import("@/lib/engines/ppt-engine");
        const pdfBytes = await renderPptToPdfBuffer(buffer, baseName);
        pdfBuffer = Buffer.from(pdfBytes);
      } else if (ext === ".docx") {
        if (process.platform === "win32") {
          throw new Error(
            "Microsoft Word native conversion could not produce the PDF output. Please ensure the document file is not password-protected or corrupted."
          );
        }
        const { renderDocxToPdfBuffer } = await import("@/lib/engines/docx-engine");
        const pdfBytes = await renderDocxToPdfBuffer(buffer);
        pdfBuffer = Buffer.from(pdfBytes);
      } else {
        throw new Error("LibreOffice conversion finished but output PDF was not found.");
      }
    }

    // Ephemeral cleanup: remove temp directory and files immediately
    try {
      const { rm } = await import("fs/promises");
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }

    return new NextResponse(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${encodeURIComponent(baseName)}.pdf"`,
      },
    });
  } catch (error: any) {
    console.error("Office to PDF conversion error:", error);
    return NextResponse.json(
      {
        error:
          error.message ||
          "Failed to convert document to PDF. Ensure LibreOffice is installed and functional.",
      },
      { status: 500 }
    );
  }
}

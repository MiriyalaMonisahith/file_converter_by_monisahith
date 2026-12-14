import { NextRequest, NextResponse } from "next/server";
import { writeFile, readFile, mkdir, rm } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";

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

    if (![".ppt", ".pptx", ".pps", ".ppsx", ".pptm"].includes(ext)) {
      return NextResponse.json(
        { error: `Native slide image export is only for PowerPoint files, received ${ext}`, powerPointUnavailable: true },
        { status: 501 }
      );
    }

    const runId = randomUUID();
    tempDir = path.join(os.tmpdir(), `openpdf-pptimg-${runId}`);
    const slidesOutDir = path.join(tempDir, "slides");
    await mkdir(slidesOutDir, { recursive: true });

    const inputPath = path.join(tempDir, `input${ext}`);
    const arrayBuffer = await file.arrayBuffer();
    await writeFile(inputPath, Buffer.from(arrayBuffer));

    const { exportSlidesWithMicrosoftPowerPoint } = await import("@/lib/engines/powerpoint-native");
    const result = await exportSlidesWithMicrosoftPowerPoint(inputPath, slidesOutDir);

    if (!result.powerPointAvailable) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      return NextResponse.json(
        { error: "Microsoft PowerPoint COM is not available on this host.", powerPointUnavailable: true },
        { status: 501 }
      );
    }

    if (!result.success || result.files.length === 0) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      return NextResponse.json(
        { error: result.error || "Failed to export exact slides from PowerPoint." },
        { status: 500 }
      );
    }

    const slides = await Promise.all(
      result.files.map(async (filePath, index) => {
        const bytes = await readFile(filePath);
        return {
          name: `${baseName}-slide-${index + 1}.png`,
          mimeType: "image/png",
          base64: bytes.toString("base64"),
        };
      })
    );

    await rm(tempDir, { recursive: true, force: true }).catch(() => {});

    return NextResponse.json({ slides });
  } catch (error: any) {
    if (tempDir && existsSync(tempDir)) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    return NextResponse.json(
      { error: error?.message || "Failed to export presentation slides." },
      { status: 500 }
    );
  }
}

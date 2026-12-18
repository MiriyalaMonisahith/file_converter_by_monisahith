import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import { existsSync, statSync } from "fs";

const execFileAsync = promisify(execFile);

let wordQueue: Promise<void> = Promise.resolve();
let excelQueue: Promise<void> = Promise.resolve();

function enqueue(kind: "word" | "excel", fn: () => Promise<NativeOfficeResult>): Promise<NativeOfficeResult> {
  if (kind === "word") {
    const next = wordQueue.then(fn, fn);
    wordQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
  const next = excelQueue.then(fn, fn);
  excelQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function resolveEngineScript(fileName: string): string | null {
  const candidates = [
    path.join(process.cwd(), "lib", "engines", fileName),
    path.resolve(__dirname, fileName),
    path.resolve(__dirname, "..", "engines", fileName),
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

export interface NativeOfficeResult {
  success: boolean;
  officeAvailable: boolean;
  error?: string;
}

async function runOfficeScript(
  kind: "word" | "excel",
  scriptName: string,
  missingMarker: RegExp,
  inputPath: string,
  outputPath: string,
  timeoutMs: number
): Promise<NativeOfficeResult> {
  if (process.platform !== "win32") {
    return { success: false, officeAvailable: false };
  }

  const scriptPath = resolveEngineScript(scriptName);
  if (!scriptPath) {
    return { success: false, officeAvailable: false };
  }

  return enqueue(kind, async () => {
    try {
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-InputPath",
          inputPath,
          "-OutputPath",
          outputPath,
        ],
        { timeout: timeoutMs }
      );

      if (existsSync(outputPath) && statSync(outputPath).size > 500) {
        return { success: true, officeAvailable: true };
      }

      return {
        success: false,
        officeAvailable: true,
        error: `Microsoft ${kind === "word" ? "Word" : "Excel"} did not produce a valid PDF output file.`,
      };
    } catch (err: any) {
      const stdout = String(err?.stdout || "");
      const stderr = String(err?.stderr || "");
      const combined = `${stdout}\n${stderr}\n${err?.message || ""}`;
      const officeAvailable = err?.code !== 2 && !missingMarker.test(combined);

      console.error(
        `Microsoft ${kind === "word" ? "Word" : "Excel"} native engine error:`,
        err?.message || err,
        stdout ? `\nStdout: ${stdout}` : "",
        stderr ? `\nStderr: ${stderr}` : ""
      );

      return {
        success: false,
        officeAvailable,
        error: stderr.trim() || err?.message || `Microsoft ${kind === "word" ? "Word" : "Excel"} conversion failed.`,
      };
    }
  });
}

/**
 * Converts Word documents (.doc, .docx, .rtf) directly to PDF using Microsoft Word COM automation.
 * Preserves 100% exact page breaks, typography, tables, headers/footers, and formatting.
 */
export async function convertWithMicrosoftWordDetailed(
  inputPath: string,
  outputPath: string,
  timeoutMs = 120000
): Promise<NativeOfficeResult> {
  return runOfficeScript("word", "convert-word.ps1", /NO_WORD_COM/i, inputPath, outputPath, timeoutMs);
}

/**
 * Converts Excel workbooks (.xls, .xlsx) directly to PDF using Microsoft Excel COM automation.
 */
export async function convertWithMicrosoftExcelDetailed(
  inputPath: string,
  outputPath: string,
  timeoutMs = 120000
): Promise<NativeOfficeResult> {
  return runOfficeScript("excel", "convert-excel.ps1", /NO_EXCEL_COM/i, inputPath, outputPath, timeoutMs);
}

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

const python = existsSync(".venv/bin/python3") ? ".venv/bin/python3" : "python3";

// Mac's synchronous child-process input can deadlock on a photo-rich PDF.
// Drain both output streams while writing stdin; never lose a Python failure.
export function inspectPdf(bytes: Uint8Array, script: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let inputError: Error | undefined;
    const reader = execFile(python, ["-c", script, ...args], {
      encoding: "utf8", timeout: 30_000, maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) return reject(Object.assign(error, { stdout, stderr }));
      if (inputError) return reject(inputError);
      resolve(stdout);
    });
    reader.stdin!.on("error", error => { inputError = error; }).end(bytes);
  });
}

export function extractPdfText(bytes: Uint8Array, separator = "\n") {
  return inspectPdf(bytes, [
    "import sys, io",
    "from pypdf import PdfReader",
    "r = PdfReader(io.BytesIO(sys.stdin.buffer.read()))",
    "print(sys.argv[1].join((p.extract_text() or '') for p in r.pages))",
  ].join("; "), separator);
}

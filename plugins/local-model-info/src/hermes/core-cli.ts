import { runStudioCore } from "./core.js";
import { createInterface } from "node:readline";

const MAX_JOB_BYTES = 64 * 1024 * 1024;
const failure = (error: unknown) => {
  const code = (error as { code?: string }).code;
  return { error: { code: code === "invalid_input" ? code : "operation_failed", message: "Model Studio could not complete the request." } };
};

if (process.argv.includes("--worker")) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let tail: Promise<void> = Promise.resolve();
  for await (const line of lines) {
    tail = tail.then(async () => {
      if (!line.trim()) return;
      try {
        if (Buffer.byteLength(line, "utf8") > MAX_JOB_BYTES) throw new Error("Request too large");
        process.stdout.write(JSON.stringify(await runStudioCore(JSON.parse(line))) + "\n");
      } catch (error) {
        process.stdout.write(JSON.stringify(failure(error)) + "\n");
      }
    });
  }
  await tail;
} else try {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_JOB_BYTES) throw new Error("Request too large");
    chunks.push(chunk);
  }
  const output = await runStudioCore(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  process.stdout.write(JSON.stringify(failure(error)));
  process.exitCode = 1;
}

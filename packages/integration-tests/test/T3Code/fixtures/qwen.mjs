import { readFileSync } from "node:fs";
// Run ONNX under Node. The ACP process uses Bun's SQLite implementation.
import { createRequire } from "node:module";
import { join } from "node:path";

const root = process.argv[2];
const { env, pipeline } = createRequire(join(root, "package.json"))("@huggingface/transformers");
env.allowRemoteModels = false;
const generate = await pipeline("text-generation", root, {
  dtype: "q4",
  device: "cpu",
  session_options: { intraOpNumThreads: 4 },
});
const text = readFileSync(0, "utf8");
const [{ generated_text }] = await generate([{ role: "user", content: text }], {
  do_sample: false,
  max_new_tokens: 32,
});
process.stdout.write(generated_text.at(-1).content);

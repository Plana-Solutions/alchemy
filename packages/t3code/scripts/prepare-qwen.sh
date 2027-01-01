#!/usr/bin/env bash
# Install the optional CPU model in a new directory outside the checkout.
set -euo pipefail
out=${1:?pass a new directory for the CPU model}
mkdir "$out"
cd "$out"
mkdir onnx
npm install --save-exact --no-fund --no-audit @huggingface/transformers@3.8.1
revision=22942cb7d7ba4cc81bb4673549ca4d4614469b5e
for file in config.json generation_config.json tokenizer_config.json tokenizer.json onnx/model_q4.onnx; do
  curl -fsSL --retry 2 -o "$file" "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/$revision/$file"
done
echo '09235a3b1c135cd04ef570e5053b5c079e028078a2cc5f76ba6a251e91bf3296  onnx/model_q4.onnx' | sha256sum -c -

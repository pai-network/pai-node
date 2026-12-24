#!/bin/sh
# Downloads the models that were compared (about 1.1 GB) and the reference packages into a folder outside the repository, and checks each file's hash.
#   bench/fetch.sh DIR        then: export PAI_BENCH_DIR=DIR
set -e
[ -n "$1" ] || { echo "usage: bench/fetch.sh DIR" >&2; exit 2; }
mkdir -p "$1/models" "$1/npm" "$1/vectors"
cd "$1"
get() { # target, sha256, path on huggingface.co
  mkdir -p "models/$(dirname "$1")"
  curl -sSfL --retry 3 -o "models/$1" "https://huggingface.co/$3"
  echo "$2  models/$1" | shasum -a 256 -c -
}
STATIC=hotchpotch/bekko-static-embedding-v1/resolve/c18167b8f244c1bc6de21ce9b710bac8a29c4615
A8M=hotchpotch/bekko-embedding-v1-a8m/resolve/c721113d59a1d91b447450324f51c4b3332c924a
QWEN=onnx-community/Qwen3-Embedding-0.6B-ONNX/resolve/main
E5=intfloat/multilingual-e5-small/resolve/main/onnx
get bekko-a8m/model.onnx 96d8cc6199e96357b21b2fb12f6d7ffd2d4abc7b182fe94b5468fbd6dc819af7 $A8M/onnx/model.onnx
get bekko-a8m/tokenizer.json 8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392 $A8M/tokenizer.json
get bekko-static/model_int8_dim512.onnx 2b906189a954cc1df2fa8ccc463a7e304dfc088f9aa2e6e0b928b24ae4200f22 $STATIC/onnx/model_int8_dim512.onnx
get bekko-static/tokenizer.json 308823060352e35bf9fff6b42ef343f31cc68fa800e284568cc44e9cc0f70a73 $STATIC/tokenizer.json
get e5-small/model.onnx dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88 $E5/model_qint8_avx512_vnni.onnx
get e5-small/tokenizer.json 0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39 $E5/tokenizer.json
get qwen3/model.onnx 6d0ea863f78b4a84afa3c7fcba1ec341572b5e28121aef77b7092b1dfdf679c7 $QWEN/onnx/model_int8.onnx
get qwen3/tokenizer.json def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a $QWEN/tokenizer.json
cd npm
[ -f package.json ] || echo '{"private":true}' > package.json
npm install --ignore-scripts --no-audit --no-fund --save-exact onnxruntime-web@1.31.1 @huggingface/tokenizers@0.3.0

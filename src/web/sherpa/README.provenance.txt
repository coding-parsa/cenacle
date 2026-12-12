Vendored sherpa-onnx WebAssembly ASR runtime (Apache-2.0, k2-fsa/sherpa-onnx),
from k2-fsa's official HF Space build (web-assembly-asr-sherpa-onnx-en,
via the echoyzd fork mirror), fetched 2026-12-13. The .data file is intentionally
empty: the Persian model is fetched at runtime into MEMFS (see app.js), not preloaded.

sha256:
  sherpa-onnx-asr.js              6297ed7520e0b4569486cd89be89045146728605418254fec4172194abc36c8d
  sherpa-onnx-wasm-main-asr.js    fbdef1775bfda9049c808d23740401e8919fc5add44c8623629266b3fdf51eef
  sherpa-onnx-wasm-main-asr.wasm  d9ab2d89cd444abfc04cb51cd2e90878ec771b0915c9e7938a2d8ad0faac5736
  sherpa-onnx-wasm-main-asr.data  e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 (empty)

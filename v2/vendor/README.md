# Bundled dependencies

- PyScript 2025.2.3 and Pyodide 0.27.2 from their upstream static distributions.
- NumPy 2.0.2, micropip 0.8.0, and packaging 24.2 from the Pyodide 0.27.2 package index. The wheel archives contain their license metadata.
- Three.js 0.172.0 and Lucide 0.468.0 from their npm distributions.
- Inter and IBM Plex Mono Latin webfont files from Google Fonts.

The directories include the corresponding upstream licenses. These assets load from the same origin as the app.

- `onnxruntime/` includes the WebAssembly-only build of `onnxruntime-web` 1.22.0
  from the published npm package, plus the upstream release's MIT license and
  third-party notices. Its modules are named .js for compatibility with the
  Windows Python HTTP server MIME types. The reconstruction worker loads it on demand.

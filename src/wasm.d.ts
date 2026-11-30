/** wrangler CompiledWasm imports resolve to a WebAssembly.Module at build time. */
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

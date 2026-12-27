// Node cannot import Workers Data modules (.bin); stub them for tests.
export async function load(url, context, nextLoad) {
  if (url.endsWith(".bin")) {
    return { format: "module", shortCircuit: true, source: "export default new Uint8Array([1]);" };
  }
  return nextLoad(url, context);
}

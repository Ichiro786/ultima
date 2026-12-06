import handler from "../worker.js";

export const config = { runtime: "edge", regions: ["bom1"] };

export default function (request) {
  return handler.fetch(request, process.env);
}

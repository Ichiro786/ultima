import handler from "../worker.js";

export const config = { runtime: "edge" };

export default function (request) {
  return handler.fetch(request, process.env);
}

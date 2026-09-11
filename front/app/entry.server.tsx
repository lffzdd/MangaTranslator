import type { EntryContext } from "react-router";
import { ServerRouter } from "react-router";
import { renderToString } from "react-dom/server";

// React Router still resolves a server entry while producing an ssr:false
// static build. Tauri never serves this response; it exists only to keep the
// build pipeline explicit and portable.
export default function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
) {
  responseHeaders.set("Content-Type", "text/html");
  const markup = renderToString(
    <ServerRouter context={routerContext} url={request.url} />,
  );
  return new Response(`<!DOCTYPE html>${markup}`, {
    headers: responseHeaders,
    status: responseStatusCode,
  });
}

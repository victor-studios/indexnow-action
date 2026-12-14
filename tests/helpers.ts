import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchLike } from "../src/indexnow.js";

export const KEY = "example-indexnow-key";

export interface Call {
  url: string;
  method: string;
  body?: string;
}

/** A fetch stand-in that answers from a table of URL to response, and records every call. */
export function fakeFetch(routes: Record<string, (call: Call) => Response | Promise<Response>>): FetchLike & { calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string, init?: RequestInit): Promise<Response> => {
    const call: Call = { url: input, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined };
    calls.push(call);
    const route = routes[input];
    if (!route) return new Response("not found", { status: 404 });
    return route(call);
  };
  return Object.assign(impl, { calls });
}

export function urlset(urls: (string | { loc: string; lastmod?: string })[]): string {
  const items = urls
    .map((entry) => (typeof entry === "string" ? { loc: entry } : entry))
    .map(({ loc, lastmod }) => `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>`;
}

export function sitemapIndex(locs: string[]): string {
  const items = locs.map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</sitemapindex>`;
}

export interface LocalSite {
  origin: string;
  host: string;
  /** Request bodies POSTed to /indexnow, parsed. */
  posts: { host: string; key: string; keyLocation: string; urlList: string[] }[];
  hits: string[];
  close: () => Promise<void>;
}

/** A real HTTP server on 127.0.0.1 that plays both the website and the IndexNow endpoint. */
export async function startSite(
  routes: (origin: string) => Record<string, string | Buffer>,
  indexNowStatus: (post: number) => number = () => 200,
): Promise<LocalSite> {
  const posts: LocalSite["posts"] = [];
  const hits: string[] = [];
  let table: Record<string, string | Buffer> = {};
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/";
    hits.push(`${request.method} ${path}`);
    if (request.method === "POST" && path === "/indexnow") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        response.writeHead(indexNowStatus(posts.length)).end();
      });
      return;
    }
    const body = table[path];
    if (body === undefined) {
      response.writeHead(404).end("not found");
      return;
    }
    response.writeHead(200, { "content-type": path.endsWith(".xml") ? "application/xml" : "text/plain" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  table = routes(origin);
  return {
    origin,
    host: `127.0.0.1:${port}`,
    posts,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

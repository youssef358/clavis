import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname } from "node:path";

/** Decides whether `password` (null: no credentials sent) may read the repository `fullName`. */
export type GitHttpAuthorizer = (fullName: string, password: string | null) => boolean;

export interface GitHttpServer {
  /** Serves `dir`, a fixture repository, at `<baseUrl>/<fullName>.git`; returns that URL. */
  serve(fullName: string, dir: string): string;
  close(): Promise<void>;
}

/**
 * A local stand-in for github.com's git endpoint for repositories that need
 * credentials. Smart HTTP is served by `git http-backend`, the CGI program that
 * ships with core git, behind GitHub's Basic challenge: a request whose password
 * `authorize` refuses — including one with no credentials — gets the 401 GitHub
 * sends for a private repository, so git fails exactly as it does against GitHub.
 * A file:// fixture cannot model this: it ignores credentials altogether.
 */
export async function startGitHttpServer(authorize: GitHttpAuthorizer): Promise<GitHttpServer> {
  const repos = new Map<string, string>();

  function header(req: IncomingMessage, name: string): string {
    const value = req.headers[name];
    return Array.isArray(value) ? value.join(", ") : (value ?? "");
  }

  function passwordOf(req: IncomingMessage): string | null {
    const authorization = req.headers.authorization ?? "";
    if (!authorization.startsWith("Basic ")) return null;
    const decoded = Buffer.from(authorization.slice("Basic ".length), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    return colon === -1 ? null : decoded.slice(colon + 1);
  }

  /**
   * Answers 500 unless an answer has already started: when git cannot be
   * spawned at all, the child reports both "error" and "close".
   */
  function fail(res: ServerResponse): void {
    if (res.headersSent) return;
    res.writeHead(500);
    res.end();
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const match = /^\/([^/]+\/[^/]+)\.git(\/.*)$/.exec(url.pathname);
    const dir = match ? repos.get(match[1]!) : undefined;
    if (!match || dir === undefined || !authorize(match[1]!, passwordOf(req))) {
      // GitHub's answer to a repository the caller may not read, whether it exists or not.
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
      res.end();
      return;
    }
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: dirname(dir),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${basename(dir)}${match[2]!}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: header(req, "content-type"),
        HTTP_CONTENT_ENCODING: header(req, "content-encoding"),
        HTTP_GIT_PROTOCOL: header(req, "git-protocol"),
      },
      // Nothing reads the backend's stderr, and an unread pipe that fills up
      // would stall it, so its diagnostics are dropped.
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    // A backend that exits early closes its stdin; git's answer still arrives.
    backend.stdin.on("error", () => undefined);
    req.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    backend.on("error", () => fail(res));
    backend.on("close", () => {
      if (res.headersSent) return;
      // CGI output: header lines, a blank line, then the body.
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      if (split === -1) {
        fail(res);
        return;
      }
      const headerText = output.subarray(0, split).toString("utf8");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of headerText.split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.end(output.subarray(split + 4));
    });
  }

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    serve(fullName, dir) {
      repos.set(fullName, dir);
      return `${baseUrl}/${fullName}.git`;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

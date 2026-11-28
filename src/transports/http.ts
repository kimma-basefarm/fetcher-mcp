import express, { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { TransportProvider } from "./types.js";
import { logger } from "../utils/logger.js";
import { registerOpenApiRoutes } from "./openapi.js";

/**
 * Check if a request is an initialization request
 */
function isInitializeRequest(body: any): boolean {
  return body?.method === "initialize" && body?.jsonrpc === "2.0";
}

/**
 * HTTP Transport Provider implementation
 * Handles HTTP and SSE communication protocols
 *
 * Two modes:
 * - Session mode (default): each `initialize` creates a dedicated MCP Server
 *   instance plus a StreamableHTTPServerTransport keyed by a generated
 *   session ID. Sessions live in process memory; a restart loses them and
 *   clients must re-initialize.
 * - Stateless mode (--stateless / MCP_STATELESS=true): every request is
 *   handled by a fresh Server + StreamableHTTPServerTransport pair that is
 *   discarded when the response completes. No session IDs are issued, so
 *   any replica can serve any request and restarts are invisible.
 */
export class HttpTransportProvider implements TransportProvider {
  private app: express.Application;
  private server: any; // HTTP server instance
  private transports: {
    streamable: Record<string, StreamableHTTPServerTransport>;
    sse: Record<string, SSEServerTransport>;
  };
  private createServerFn: (() => Server) | null = null;

  /**
   * Create HTTP Transport Provider
   * @param host Host address
   * @param port Port number
   * @param stateless Handle every request with a fresh Server + transport pair
   */
  constructor(
    private host: string = "localhost",
    private port: number = 3000,
    private stateless: boolean = false
  ) {
    this.app = express();
    this.app.use(express.json());

    this.transports = {
      streamable: {},
      sse: {},
    };
  }

  /**
   * Connect HTTP transport to MCP servers
   * @param createServer Factory creating a fresh MCP server instance
   */
  async connect(createServer: () => Server): Promise<void> {
    this.createServerFn = createServer;

    logger.info(
      `[Transport] Connecting server using HTTP transport (${
        this.stateless ? "stateless" : "session"
      } mode), listening on ${this.host}:${this.port}`
    );

    // Initialize Express routes
    this.setupRoutes();

    // Start HTTP server
    return new Promise((resolve) => {
      this.server = this.app.listen(this.port, this.host, () => {
        logger.info(
          `[Transport] HTTP server started, access at http://${this.host}:${this.port}`
        );
        resolve();
      });
    });
  }

  /**
   * Close HTTP transport connection
   */
  async close(): Promise<void> {
    // Close all transports
    Object.values(this.transports.streamable).forEach((transport) => {
      try {
        transport.close();
      } catch (err) {
        logger.error(
          `[Transport] Failed to close Streamable HTTP transport: ${err}`
        );
      }
    });

    Object.values(this.transports.sse).forEach((transport) => {
      try {
        transport.close();
      } catch (err) {
        logger.error(`[Transport] Failed to close SSE transport: ${err}`);
      }
    });

    // Close HTTP server
    if (this.server) {
      return new Promise((resolve, reject) => {
        this.server.close((err: Error) => {
          if (err) {
            logger.error(`[Transport] Failed to close HTTP server: ${err}`);
            reject(err);
          } else {
            logger.info("[Transport] HTTP server closed");
            resolve();
          }
        });
      });
    }

    return Promise.resolve();
  }

  /**
   * Tear down a stateless Server + transport pair once its response
   * stream has finished.
   */
  private async closeStatelessPair(
    server: Server,
    transport: StreamableHTTPServerTransport
  ): Promise<void> {
    try {
      await transport.close();
    } catch (err) {
      logger.error(
        `[Transport] Failed to close stateless transport: ${err}`
      );
    }
    try {
      await server.close();
    } catch (err) {
      logger.error(`[Transport] Failed to close stateless MCP server: ${err}`);
    }
  }

  /**
   * Set up Express routes
   */
  private setupRoutes(): void {
    // Streamable HTTP endpoint (modern MCP clients)
    this.app.post("/mcp", async (req: Request, res: Response) => {
      await this.handleStreamableHttpRequest(req, res);
    });

    // Handle GET requests (server-to-client notifications)
    this.app.get("/mcp", async (req: Request, res: Response) => {
      if (this.stateless) {
        this.sendStatelessMethodNotAllowed(req, res);
        return;
      }
      await this.handleSessionRequest(req, res);
    });

    // Handle DELETE requests (session termination)
    this.app.delete("/mcp", async (req: Request, res: Response) => {
      if (this.stateless) {
        this.sendStatelessMethodNotAllowed(req, res);
        return;
      }
      await this.handleSessionRequest(req, res);
    });

    // SSE endpoint (legacy MCP clients)
    this.app.get("/sse", async (req: Request, res: Response) => {
      if (this.stateless) {
        res
          .status(404)
          .send("Not Found: SSE transport is not available in stateless mode");
        return;
      }
      await this.handleSseRequest(req, res);
    });

    // SSE message endpoint (legacy MCP clients)
    this.app.post("/messages", async (req: Request, res: Response) => {
      if (this.stateless) {
        res
          .status(404)
          .send("Not Found: SSE transport is not available in stateless mode");
        return;
      }
      await this.handleSseMessageRequest(req, res);
    });

    // OpenAPI REST routes
    registerOpenApiRoutes(this.app);

    // Root path response
    this.app.get("/", (_req: Request, res: Response) => {
      res.send(`
        <html>
          <head><title>MCP Browser Server</title></head>
          <body>
            <h1>MCP Browser Server is running</h1>
            <p>This is an MCP server providing browser automation functionality.</p>
            <p>Supported endpoints:</p>
            <ul>
              <li><code>/mcp</code> - Streamable HTTP endpoint (modern MCP protocol)</li>
              <li><code>/sse</code> - SSE endpoint (legacy MCP protocol)</li>
              <li><code>/openapi.json</code> - OpenAPI 3.1 specification</li>
              <li><code>/tools/{name}</code> - REST tool endpoints</li>
            </ul>
          </body>
        </html>
      `);
    });
  }

  /**
   * Reject GET/DELETE /mcp in stateless mode: there are no sessions to
   * stream notifications for or terminate.
   */
  private sendStatelessMethodNotAllowed(req: Request, res: Response): void {
    logger.error(
      `[Transport] Stateless mode: ${req.method} /mcp is not supported`
    );
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: `Method Not Allowed: ${req.method} /mcp requires a session-based server`,
      },
      id: null,
    });
  }

  /**
   * Handle Streamable HTTP requests
   */
  private async handleStreamableHttpRequest(
    req: Request,
    res: Response
  ): Promise<void> {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    let server: Server | undefined;

    try {
      if (this.stateless) {
        // Stateless mode: fresh Server + transport per request, no session
        // IDs. Drop any stale Mcp-Session-Id header so clients that cached
        // one from a session-mode deployment still get served.
        delete req.headers["mcp-session-id"];
        const reqServer = this.createServerFn!();
        const reqTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        server = reqServer;
        transport = reqTransport;

        // Discard the pair once the response stream is done
        res.on("close", () => {
          this.closeStatelessPair(reqServer, reqTransport).catch((err) =>
            logger.error(
              `[Transport] Failed to clean up stateless request: ${err}`
            )
          );
        });

        await reqServer.connect(reqTransport);
      } else if (sessionId && this.transports.streamable[sessionId]) {
        // Reuse existing transport
        logger.debug(`[Transport] Reusing existing session ID: ${sessionId}`);
        transport = this.transports.streamable[sessionId];
      } else if (!sessionId && isInitializeRequest(req.body)) {
        // Initialize new transport with its own dedicated Server instance so
        // multiple sessions can be connected concurrently
        logger.debug("[Transport] Initializing new StreamableHTTP transport");
        const newServer = this.createServerFn!();
        const newTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId: string) => {
            logger.debug(
              `[Transport] StreamableHTTP session initialized: ${sessionId}`
            );
            this.transports.streamable[sessionId] = newTransport;
          },
        });

        // Clean up transport
        newTransport.onclose = () => {
          if (newTransport.sessionId) {
            logger.debug(
              `[Transport] Closing StreamableHTTP session: ${newTransport.sessionId}`
            );
            delete this.transports.streamable[newTransport.sessionId];
          }
          newServer
            .close()
            .catch((err) =>
              logger.error(`[Transport] Failed to close MCP server: ${err}`)
            );
        };

        server = newServer;
        transport = newTransport;

        // Connect to MCP server
        await newServer.connect(newTransport);
      } else {
        // Invalid request
        logger.error(
          "[Transport] Invalid request: No session ID and not an initialization request"
        );
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Bad Request: No valid session ID provided",
          },
          id: null,
        });
        return;
      }

      // Handle request
      await transport.handleRequest(req, res, req.body);
    } catch (error: any) {
      logger.error(
        `[Transport] Error handling StreamableHTTP request: ${error.message}`
      );
      if (this.stateless && server && transport) {
        this.closeStatelessPair(server, transport).catch((err) =>
          logger.error(
            `[Transport] Failed to clean up stateless request: ${err}`
          )
        );
      }
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: `Internal server error: ${error.message}`,
          },
          id: null,
        });
      }
    }
  }

  /**
   * Handle session requests (GET/DELETE)
   */
  private async handleSessionRequest(
    req: Request,
    res: Response
  ): Promise<void> {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId || !this.transports.streamable[sessionId]) {
      logger.error(`[Transport] Invalid or missing session ID: ${sessionId}`);
      res.status(400).send("Invalid or missing session ID");
      return;
    }

    try {
      const transport = this.transports.streamable[sessionId];
      await transport.handleRequest(req, res);
    } catch (error: any) {
      logger.error(
        `[Transport] Error handling session request: ${error.message}`
      );
      if (!res.headersSent) {
        res.status(500).send(`Internal server error: ${error.message}`);
      }
    }
  }

  /**
   * Handle SSE requests (legacy clients)
   */
  private async handleSseRequest(
    req: Request,
    res: Response
  ): Promise<void> {
    try {
      logger.debug("[Transport] Initializing SSE transport");
      const transport = new SSEServerTransport("/messages", res);
      this.transports.sse[transport.sessionId] = transport;

      res.on("close", () => {
        logger.debug(`[Transport] Closing SSE session: ${transport.sessionId}`);
        delete this.transports.sse[transport.sessionId];
      });

      const server = this.createServerFn!();
      await server.connect(transport);
    } catch (error: any) {
      logger.error(
        `[Transport] Error handling SSE request: ${error.message}`
      );
      if (!res.headersSent) {
        res.status(500).send(`Internal server error: ${error.message}`);
      }
    }
  }

  /**
   * Handle SSE message requests (legacy clients)
   */
  private async handleSseMessageRequest(
    req: Request,
    res: Response
  ): Promise<void> {
    const sessionId = req.query.sessionId as string;
    const transport = sessionId ? this.transports.sse[sessionId] : undefined;

    if (transport) {
      try {
        await transport.handlePostMessage(req, res, req.body);
      } catch (error: any) {
        logger.error(
          `[Transport] Error handling SSE message request: ${error.message}`
        );
        if (!res.headersSent) {
          res.status(500).send(`Internal server error: ${error.message}`);
        }
      }
    } else {
      logger.error(
        `[Transport] No transport found for session ID: ${sessionId}`
      );
      res.status(400).send("No transport found for session ID");
    }
  }
}

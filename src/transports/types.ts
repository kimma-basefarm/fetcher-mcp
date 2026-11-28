import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Response, Request } from "express";

/**
 * Transport configuration interface
 */
export interface TransportConfig {
  type: "stdio" | "http";
  port?: number;
  host?: string;
  /**
   * Stateless HTTP mode: handle each request with a fresh Server +
   * transport pair and never issue session IDs (Streamable HTTP).
   */
  stateless?: boolean;
}

/**
 * Transport provider interface
 * Defines common methods for creating and connecting transports
 */
export interface TransportProvider {
  /**
   * Connect transport layer to MCP servers
   * @param createServer Factory that creates a fresh MCP server instance.
   *   Called once for stdio, and once per session/request for HTTP.
   */
  connect(createServer: () => Server): Promise<void>;

  /**
   * Close transport connection
   */
  close(): Promise<void>;
}

/**
 * HTTP transport session
 */
export interface HttpSession {
  sessionId: string;
  transport: any; // Actual type depends on implementation
}

/**
 * SSE transport request handler interface
 */
export interface SseRequestHandler {
  handleRequest(req: Request, res: Response, body?: any): Promise<void>;
  handlePostMessage(req: Request, res: Response, body?: any): Promise<void>;
}

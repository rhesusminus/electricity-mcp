export interface EleringErrorOptions {
  status?: number | undefined;
  messages: readonly string[];
  url: string;
  cause?: unknown;
}

export class EleringError extends Error {
  readonly status: number | undefined;
  readonly messages: readonly string[];
  readonly url: string;

  constructor(options: EleringErrorOptions) {
    const statusPrefix = options.status !== undefined ? `HTTP ${String(options.status)}: ` : "";
    const detail = options.messages.length > 0 ? options.messages.join("; ") : "Unknown error";
    super(`Elering API error (${options.url}): ${statusPrefix}${detail}`, {
      cause: options.cause,
    });
    this.name = "EleringError";
    this.status = options.status;
    this.messages = options.messages;
    this.url = options.url;
  }
}

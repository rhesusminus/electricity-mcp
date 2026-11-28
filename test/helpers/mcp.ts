import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect } from "vitest";
import type { EleringClient } from "../../src/elering/client.js";
import { createServer } from "../../src/server.js";

export function extractFirstText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const first: unknown = content[0];
  if (
    typeof first === "object" &&
    first !== null &&
    "text" in first &&
    typeof first.text === "string"
  ) {
    return first.text;
  }
  return "";
}

export function assertToolSuccess(result: Readonly<Record<string, unknown>>): void {
  const isError = Boolean(result["isError"]);
  expect({
    isError,
    errorText: isError ? extractFirstText(result["content"]) : "",
  }).toEqual({
    isError: false,
    errorText: "",
  });
}

export async function connectInMemory(
  eleringClient: EleringClient,
  now?: () => Date,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer({ eleringClient, now });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unit-test-client", version: "0.1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

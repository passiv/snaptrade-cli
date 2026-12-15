import { z } from "zod";
import type { OAuthTokenResponse } from "./oauth.ts";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const deviceResponse = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().default(5),
});
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
  sub: z
    .union([
      z.string(),
      z.object({
        email: z.string().optional(),
        snaptrade_user_id: z.string().optional(),
      }),
    ])
    .optional(),
});

export async function requestDeviceToken(
  metadata: { device_authorization_endpoint?: string; token_endpoint: string },
  clientId: string,
): Promise<OAuthTokenResponse> {
  if (!metadata.device_authorization_endpoint) {
    throw new Error("This SnapTrade server does not support device sign-in.");
  }
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  const started = Date.now();
  const response = await fetch(metadata.device_authorization_endpoint, {
    method: "POST",
    headers,
    body: new URLSearchParams({ client_id: clientId, scope: "read" }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(
      `Could not start SnapTrade device sign-in (${response.status}).`,
    );
  }
  const device = deviceResponse.parse(await response.json());
  const deadline = started + device.expires_in * 1000;
  console.log(`\nOpen ${device.verification_uri} in any browser.`);
  console.log(`Enter code: ${device.user_code}`);
  console.log("Approve the SnapTrade CLI request. Waiting for sign-in...\n");

  let intervalMs = device.interval * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())),
    );
    if (Date.now() >= deadline) break;
    let poll: Response;
    let payload: unknown;
    const signal = AbortSignal.timeout(Math.min(30_000, deadline - Date.now()));
    try {
      poll = await fetch(metadata.token_endpoint, {
        method: "POST",
        headers,
        body: new URLSearchParams({
          grant_type: DEVICE_GRANT,
          device_code: device.device_code,
          client_id: clientId,
        }),
        signal,
      });
      // A timeout can interrupt either the headers or the response body.
      payload = await poll.json();
    } catch (error) {
      if (
        (error instanceof Error && error.name === "TimeoutError") ||
        (signal.aborted && signal.reason?.name === "TimeoutError")
      ) {
        intervalMs *= 2;
        continue;
      }
      throw error;
    }
    if (poll.ok) return tokenResponse.parse(payload);
    const parsed = z.object({ error: z.string() }).safeParse(payload);
    const code = parsed.success ? parsed.data.error : "unknown_error";
    if (code === "authorization_pending") continue;
    if (code === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (code === "access_denied")
      throw new Error("SnapTrade device sign-in was denied.");
    if (["expired_token", "device_not_found"].includes(code)) break;
    if (code === "unauthorized_client") {
      throw new Error(
        "Device sign-in is not enabled for the SnapTrade CLI on this server.",
      );
    }
    throw new Error(`SnapTrade device sign-in failed (${poll.status}).`);
  }
  throw new Error(
    "SnapTrade device sign-in expired. Run snaptrade login --device to get a new code.",
  );
}

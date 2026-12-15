import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureConsole, useIsolatedConfigHome } from "./helpers/cli.ts";

const metadata = {
  device_authorization_endpoint:
    "https://api.snaptrade.com/oauth/device_authorization/",
  token_endpoint: "https://api.snaptrade.com/oauth/token/",
  revocation_endpoint: "https://api.snaptrade.com/oauth/revoke_token/",
};
const grant = {
  device_code: "private-device-code",
  user_code: "ABCD1234",
  verification_uri: "https://dashboard.snaptrade.com/oauth/device",
  expires_in: 60,
  interval: 5,
};

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  useIsolatedConfigHome();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock("open");
});

describe("Personal device sign-in", () => {
  it("waits for approval, respects slow-down, then stores refreshable Personal credentials without opening a browser", async () => {
    const output = captureConsole();
    const open = vi.fn();
    vi.doMock("open", () => ({ default: open }));
    const polls: { time: number; body: URLSearchParams }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/.well-known/oauth-authorization-server"))
          return Response.json(metadata);
        if (url === metadata.device_authorization_endpoint) {
          expect(
            new URLSearchParams(init?.body as URLSearchParams).get("scope"),
          ).toBe("read");
          return Response.json(grant);
        }
        if (url === metadata.token_endpoint) {
          polls.push({
            time: Date.now(),
            body: new URLSearchParams(init?.body as URLSearchParams),
          });
          if (polls.length === 1)
            return Response.json(
              { error: "authorization_pending" },
              { status: 400 },
            );
          if (polls.length === 2)
            return Response.json({ error: "slow_down" }, { status: 400 });
          return Response.json({
            access_token: "access",
            refresh_token: "refresh",
            expires_in: 3600,
            scope: "read",
            sub: {
              email: "test@example.com",
              snaptrade_user_id: "personal-user",
            },
          });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );
    const { loginWithOAuth, OAUTH_CLIENT_ID } = await import(
      "../src/utils/oauth.ts"
    );
    const settings = await import("../src/utils/settings.ts");
    const start = Date.now();
    const login = loginWithOAuth("device");
    await vi.runAllTimersAsync();
    await login;
    expect(open).not.toHaveBeenCalled();
    expect(polls.map((poll) => poll.time - start)).toEqual([
      5000, 10000, 20000,
    ]);
    expect(Object.fromEntries(polls[0].body)).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: grant.device_code,
      client_id: OAUTH_CLIENT_ID,
    });
    expect(settings.getProfile()).toMatchObject({
      accountType: "personal",
      authMode: "oauth",
      oauthFlow: "device",
      oauthAccessToken: "access",
      oauthRefreshToken: "refresh",
      oauthScope: "read",
      oauthSubject: "personal-user",
      oauthEmail: "test@example.com",
    });
    expect(output.all()).toContain(grant.verification_uri);
    expect(output.all()).toContain(grant.user_code);
    expect(output.all()).not.toContain(grant.device_code);
    expect(output.all()).not.toContain("refresh");
  });

  it.each([
    "access_denied",
    "expired_token",
    "device_not_found",
    "unauthorized_client",
    "invalid_grant",
  ])(
    "stops on %s without replacing existing profile credentials",
    async (error) => {
      captureConsole();
      const fetch = vi.fn(async (url: string) => {
        if (url.endsWith("/.well-known/oauth-authorization-server"))
          return Response.json(metadata);
        if (url === metadata.device_authorization_endpoint)
          return Response.json(grant);
        return Response.json({ error }, { status: 400 });
      });
      vi.stubGlobal("fetch", fetch);
      const settings = await import("../src/utils/settings.ts");
      settings.saveProfile({
        authMode: "apiKey",
        accountType: "personal",
        clientId: "old-client",
        consumerKey: "old-key",
      });
      const original = settings.getProfile();
      const { loginWithOAuth } = await import("../src/utils/oauth.ts");
      const failed = expect(loginWithOAuth("device")).rejects.toThrow();
      await vi.runAllTimersAsync();
      await failed;
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(settings.getProfile()).toEqual(original);
    },
  );

  it("expires locally even if the server keeps returning pending, using five seconds when interval is omitted", async () => {
    captureConsole();
    const fetch = vi.fn(async (url: string) =>
      url === metadata.device_authorization_endpoint
        ? Response.json({ ...grant, expires_in: 12, interval: undefined })
        : Response.json({ error: "authorization_pending" }, { status: 400 }),
    );
    vi.stubGlobal("fetch", fetch);
    const { requestDeviceToken } = await import("../src/utils/oauthDevice.ts");
    const failed = expect(
      requestDeviceToken(metadata, "client"),
    ).rejects.toThrow("expired");
    await vi.runAllTimersAsync();
    await failed;
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("backs off after a polling timeout", async () => {
    captureConsole();
    const times: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === metadata.device_authorization_endpoint)
          return Response.json(grant);
        times.push(Date.now());
        if (times.length === 1)
          throw new DOMException("Timeout", "TimeoutError");
        return Response.json({ access_token: "access", scope: "read" });
      }),
    );
    const { requestDeviceToken } = await import("../src/utils/oauthDevice.ts");
    const result = requestDeviceToken(metadata, "client");
    await vi.runAllTimersAsync();
    await result;
    expect(times[1] - times[0]).toBe(10000);
  });

  it("recovers when headers arrive but the response body times out", async () => {
    captureConsole();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException("Timed out", "TimeoutError")),
        ms,
      );
      return controller.signal;
    });
    const polls: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === metadata.device_authorization_endpoint)
          return Response.json(grant);
        polls.push(Date.now());
        if (polls.length === 1) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('{"access_token":'),
                );
                init!.signal!.addEventListener("abort", () =>
                  controller.error(
                    new DOMException("Body aborted", "AbortError"),
                  ),
                );
              },
            }),
          );
        }
        return Response.json({
          access_token: "after-body-timeout",
          scope: "read",
        });
      }),
    );
    const { requestDeviceToken } = await import("../src/utils/oauthDevice.ts");
    const result = requestDeviceToken(metadata, "client");
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({
      access_token: "after-body-timeout",
    });
    expect(polls[1] - polls[0]).toBe(40_000);
  });

  it("does not start polling when discovery lacks device authorization", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { requestDeviceToken } = await import("../src/utils/oauthDevice.ts");
    await expect(
      requestDeviceToken({ token_endpoint: metadata.token_endpoint }, "client"),
    ).rejects.toThrow("does not support");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects malformed device responses without polling", async () => {
    const fetch = vi.fn(async () => Response.json({ ...grant, interval: 0 }));
    vi.stubGlobal("fetch", fetch);
    const { requestDeviceToken } = await import("../src/utils/oauthDevice.ts");
    await expect(requestDeviceToken(metadata, "client")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retains device sign-in after logout and never opens browser consent when trading is requested", async () => {
    const open = vi.fn();
    vi.doMock("open", () => ({ default: open }));
    const settings = await import("../src/utils/settings.ts");
    settings.saveProfile({ authMode: "oauth", oauthFlow: "device" });
    const { ensureOAuthLogin } = await import("../src/utils/oauth.ts");
    await expect(ensureOAuthLogin("trade")).rejects.toThrow(
      "Device sign-in is read-only",
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("uses the existing client ID to refresh and revoke device tokens", async () => {
    const bodies: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/.well-known/oauth-authorization-server"))
          return Response.json(metadata);
        bodies.push(new URLSearchParams(init?.body as URLSearchParams));
        if (url === metadata.token_endpoint)
          return Response.json({
            access_token: "new-access",
            refresh_token: "new-refresh",
            expires_in: 3600,
          });
        return new Response(null, { status: 200 });
      }),
    );
    const settings = await import("../src/utils/settings.ts");
    settings.saveProfile({
      authMode: "oauth",
      oauthFlow: "device",
      oauthAccessToken: "old-access",
      oauthRefreshToken: "old-refresh",
      oauthScope: "read",
    });
    const { refreshOAuthToken, revokeOAuthTokensForProfile, OAUTH_CLIENT_ID } =
      await import("../src/utils/oauth.ts");
    await refreshOAuthToken();
    expect(settings.getProfile()).toMatchObject({
      oauthFlow: "device",
      oauthScope: "read",
      oauthAccessToken: "new-access",
    });
    await revokeOAuthTokensForProfile(settings.getProfile());
    expect(bodies.map((body) => body.get("client_id"))).toEqual([
      OAUTH_CLIENT_ID,
      OAUTH_CLIENT_ID,
      OAUTH_CLIENT_ID,
    ]);
    expect(bodies[1].get("token")).toBe("new-refresh");
    expect(bodies[2].get("token")).toBe("new-access");
  });
});

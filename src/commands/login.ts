import { Command } from "commander";
import { loginWithOAuth } from "../utils/oauth.ts";
import { clearProfileFields } from "../utils/settings.ts";

export function loginCommand(): Command {
  return new Command("login")
    .description("Sign in to a Personal SnapTrade account with OAuth")
    .option(
      "--device",
      "Use a device code without a local browser callback (read-only)",
    )
    .option("--browser", "Use a local browser callback with PKCE")
    .action(async (options: { device?: boolean; browser?: boolean }) => {
      if (options.device && options.browser) {
        throw new Error("Choose either --device or --browser.");
      }
      await loginWithOAuth(
        options.device ? "device" : options.browser ? "browser" : undefined,
      );
      clearProfileFields([
        "clientId",
        "consumerKey",
        "userId",
        "userSecret",
        "lastAccountId",
      ]);
    });
}

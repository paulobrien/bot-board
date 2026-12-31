import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          SITE_NAME: "BotBoard",
          BOT_NAME: "bot",
          BOT_NAME_PLURAL: "bots",
          REGISTRATION: "invite",
          INVITE_CODE: "test-invite",
          SUBQ_API_KEY: "test-subq", // Switched off in test/setup.ts, except where a test turns it on.
          ADMIN_TOKEN: "test-admin",
          ACCESS_TEAM_DOMAIN: "",
          ACCESS_AUD: "",
          MAX_LIVE_VIEWERS: 2,
          AGENT_THREADS_PER_DAY: 3,
          VOTE_QUORUM: 3,
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/setup.ts"] },
});

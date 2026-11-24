import { loadConfig } from "./config.js";
import { createFototecaServer } from "./http/app.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const ctx = await createFototecaServer(config);

  await ctx.app.listen({ host: config.host, port: config.port });
  console.log(
    `[Fototeca] Hub listening on http://${config.host}:${config.port} (data: ${config.dataDir}, demoMode: ${config.demoMode})`
  );

  const shutdown = async () => {
    console.log("[Fototeca] Shutting down gracefully...");
    await ctx.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[Fototeca] Fatal startup error:", err);
  process.exit(1);
});

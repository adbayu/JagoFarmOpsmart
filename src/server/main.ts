import path from "node:path";
import express from "express";
import pg from "pg";
import { createApp } from "./app.js";
import { postgresDatabase } from "./db.js";
import { createLocalAuth } from "./identity.js";
import { startNotificationWorker } from "../modules/notifications/worker.js";
import { startKolabSyncWorker } from "../modules/kolab-sync/worker.js";
if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL in .env");
const production = process.env.NODE_ENV === "production";
const origin =
  process.env.APP_ORIGIN ?? (production ? "" : "http://127.0.0.1:5173");
if (!origin || (production && !origin.startsWith("https://")))
  throw new Error(
    "Set APP_ORIGIN to the HTTPS application origin in production",
  );
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
});
const db = postgresDatabase(pool);
const auth = createLocalAuth(db, { origin, secureCookies: production });
const app = createApp(db, auth.resolveIdentity, auth);
// Optional single-origin hosting: serve the built client from this process.
const staticDir = process.env.STATIC_DIR;
if (staticDir) {
  const root = path.resolve(staticDir);
  // The client build shares dist/ with the compiled server; never serve that.
  app.use("/server", (_request, response) => {
    response.status(404).end();
  });
  app.use(express.static(root, { index: false }));
  app.get(/^\/(?!api(?:\/|$)).*/, (_request, response) => {
    response.sendFile(path.join(root, "index.html"));
  });
}
const stopNotificationWorker = startNotificationWorker(db);
const stopKolabSyncWorker = startKolabSyncWorker(db);
const server = app.listen(
  Number(process.env.PORT ?? 3001),
  process.env.HOST ?? "127.0.0.1",
  () => console.log("OpSmart API ready"),
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stopNotificationWorker();
    stopKolabSyncWorker();
    server.close(() => {
      void pool.end();
    });
  });

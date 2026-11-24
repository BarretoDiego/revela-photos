import { loadConfig } from "./config.js";
import { FototecaDatabase } from "./db/database.js";
import { generateDeviceToken, sha256Hex } from "./pairing/pairing-v2.js";

const db = new FototecaDatabase(loadConfig());

try {
  const owner = db.getDefaultOwner();
  const token = generateDeviceToken();
  db.createDevice({
    userId: owner.id,
    name: process.argv.slice(2).join(" ").trim().slice(0, 100) || "Navegador do dono",
    platform: "web",
    role: owner.role,
    tokenHash: sha256Hex(token),
  });
  console.log(token);
} finally {
  db.close();
}

import fs from "fs";
import path from "path";
import { connectMongo, getCollection, closeMongo } from "../database/mongo.js";
import { getRedisClient, closeRedis } from "../database/redis.js";

export const CHAVE_PERSONAIS = "treinna:geo:personais";

function getGeoInitConfig() {
  const possiblePaths = [
    path.resolve(process.cwd(), "init", "geo-init.json"),
    path.resolve(process.cwd(), "..", "init", "geo-init.json"),
    path.resolve("/app", "init", "geo-init.json"),
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf-8"));
  }
  throw new Error("Arquivo init/geo-init.json não encontrado.");
}

/**
 * Prepara os dados geográficos:
 * 1. MongoDB: garante o índice 2dsphere no campo "localizacao" das academias
 *    (as coordenadas, em GeoJSON, já vêm do init/mongo-init.js)
 * 2. Redis: posição inicial dos personal trainers (GEOADD)
 * Pode rodar várias vezes: o índice não é duplicado e as posições voltam às iniciais.
 */
export async function seedGeo() {
  const config = getGeoInitConfig();
  await connectMongo();

  const gyms = getCollection("gyms");
  await gyms.createIndex({ localizacao: "2dsphere" });
  const comLocalizacao = await gyms.countDocuments({ "localizacao.type": "Point" });

  const redis = getRedisClient();
  await redis.del(CHAVE_PERSONAIS);
  for (const [nome, [lon, lat]] of Object.entries<number[]>(config.personais)) {
    // GEOADD recebe longitude ANTES da latitude
    await redis.geoadd(CHAVE_PERSONAIS, lon, lat, nome);
  }

  console.log(`[Geo] Índice 2dsphere em gyms.localizacao (${comLocalizacao} academias com coordenadas) e ${Object.keys(config.personais).length} personais no Redis.`);

  await closeMongo();
  await closeRedis();
}

if (process.argv[1] && process.argv[1].includes("seed-geo")) {
  seedGeo().catch((err) => {
    console.error("Erro ao carregar os dados geográficos:", err);
    process.exit(1);
  });
}

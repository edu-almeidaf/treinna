import { Request, Response } from "express";
import { getCollection } from "../database/mongo.js";
import { getRedisClient, redisDisponivel, LIMITE_REDIS_MS } from "../database/redis.js";
import { comLimite } from "../database/limite.js";
import { getElasticClient, LIMITE_ELASTIC_MS } from "../database/elastic.js";
import { CHAVE_PERSONAIS } from "../scripts/seed-geo.js";

// Lê ?lat=&lon=&raio_km= da URL. Devolve null se a posição não veio ou é inválida.
function lerPosicao(query: Request["query"], raioPadraoKm = 1) {
  const lat = Number(query.lat);
  const lon = Number(query.lon);
  const raioKm = query.raio_km === undefined ? raioPadraoKm : Number(query.raio_km);
  const valida = query.lat !== undefined && query.lon !== undefined
    && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && raioKm > 0;
  return valida ? { lat, lon, raioKm } : null;
}

const ERRO_POSICAO = "Informe a posição em ?lat=&lon= (graus decimais) e, se quiser, o raio em ?raio_km= (padrão 1).";
// A posição dos personais só existe no Redis: sem ele, a resposta certa é 503, e rápido
const ERRO_REDIS = "Posição dos personais indisponível no momento: o Redis está fora do ar.";

// Distância em linha reta entre dois pontos (fórmula de haversine), em km.
// Só serve para mostrar o número na resposta: quem filtra e ordena é o $near.
function distanciaKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (graus: number) => (graus * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

/**
 * "O que está perto de mim?" no Treinna:
 * 1. MongoDB: academias parceiras (endereço fixo, fonte da verdade) — $near + índice 2dsphere
 * 2. Redis: personal trainers (posição que muda o tempo todo) — GEOSEARCH
 * 3. Redis: o personal se moveu — GEOADD
 * 4. ElasticSearch: modalidade digitada + distância — geo_distance
 */
export class PertoController {
  /**
   * GET /api/perto/academias?lat=-25.3935&lon=-51.4620&raio_km=1
   */
  static async academias(req: Request, res: Response): Promise<void> {
    const posicao = lerPosicao(req.query);
    if (!posicao) {
      res.status(400).json({ erro: ERRO_POSICAO });
      return;
    }
    const { lat, lon, raioKm } = posicao;

    try {
      // $near já devolve do mais perto para o mais longe
      const academias = await getCollection("gyms")
        .find({
          ativo: true,
          localizacao: {
            $near: {
              $geometry: { type: "Point", coordinates: [lon, lat] }, // longitude primeiro
              $maxDistance: raioKm * 1000, // metros
            },
          },
        })
        .project({ nome: 1, modalidades: 1, mensalidade_base: 1, localizacao: 1 })
        .toArray();

      res.json({
        origem: "MONGODB ($near com índice 2dsphere)",
        posicao: { lat, lon },
        raio_km: raioKm,
        total: academias.length,
        academias: academias.map((gym) => {
          const [gymLon, gymLat] = gym.localizacao.coordinates;
          return {
            id: gym._id,
            nome: gym.nome,
            modalidades: gym.modalidades,
            mensalidade_base: gym.mensalidade_base,
            distancia_km: Number(distanciaKm(lat, lon, gymLat, gymLon).toFixed(2)),
          };
        }),
      });
    } catch (err: any) {
      res.status(503).json({ erro: "Academias próximas indisponíveis no momento. Tente novamente em instantes.", detalhe: err.message });
    }
  }

  /**
   * GET /api/perto/personais?lat=-25.3935&lon=-51.4620&raio_km=1
   */
  static async personais(req: Request, res: Response): Promise<void> {
    const posicao = lerPosicao(req.query);
    if (!posicao) {
      res.status(400).json({ erro: ERRO_POSICAO });
      return;
    }
    const { lat, lon, raioKm } = posicao;

    if (!redisDisponivel()) {
      res.status(503).json({ erro: ERRO_REDIS });
      return;
    }

    try {
      const resposta = (await comLimite(getRedisClient().call(
        "GEOSEARCH", CHAVE_PERSONAIS, "FROMLONLAT", lon, lat,
        "BYRADIUS", raioKm, "km", "ASC", "WITHDIST"
      ), LIMITE_REDIS_MS)) as [string, string][];

      res.json({
        origem: "REDIS (GEOSEARCH)",
        chave: CHAVE_PERSONAIS,
        raio_km: raioKm,
        total: resposta.length,
        personais: resposta.map(([nome, km]) => ({ nome, distancia_km: Number(km) })),
      });
    } catch (err: any) {
      res.status(503).json({ erro: ERRO_REDIS, detalhe: err.message });
    }
  }

  /**
   * PATCH /api/perto/personais/:nome
   * Body: { "lat": -25.3950, "lon": -51.4600 }
   */
  static async moverPersonal(req: Request, res: Response): Promise<void> {
    const posicao = lerPosicao(req.body ?? {});
    if (!posicao) {
      res.status(400).json({ erro: "Informe 'lat' e 'lon' (graus decimais) no corpo da requisição." });
      return;
    }
    const { lat, lon } = posicao;

    if (!redisDisponivel()) {
      res.status(503).json({ erro: ERRO_REDIS });
      return;
    }

    try {
      // GEOADD recebe longitude ANTES da latitude; se o personal já existe, só atualiza a posição
      await comLimite(getRedisClient().geoadd(CHAVE_PERSONAIS, lon, lat, req.params.nome), LIMITE_REDIS_MS);
      res.json({ personal: req.params.nome, nova_posicao: { lat, lon } });
    } catch (err: any) {
      res.status(503).json({ erro: ERRO_REDIS, detalhe: err.message });
    }
  }

  /**
   * GET /api/perto/academias/busca?q=crossfit&lat=-25.3935&lon=-51.4620&raio_km=1&ordem=distancia
   * ordem=relevancia (padrão) ou ordem=distancia
   */
  static async buscarAcademias(req: Request, res: Response): Promise<void> {
    const termo = String(req.query.q || "").trim();
    const posicao = lerPosicao(req.query);
    if (!termo || !posicao) {
      res.status(400).json({ erro: `Informe o texto da busca em ?q= . ${ERRO_POSICAO}` });
      return;
    }
    const { lat, lon, raioKm } = posicao;
    const porDistancia = req.query.ordem === "distancia";
    const distancia = { _geo_distance: { localizacao: { lat, lon }, order: "asc", unit: "km" } };

    try {
      const resposta = await comLimite(getElasticClient().search({
        index: "academias",
        query: {
          bool: {
            must: { multi_match: { query: termo, fields: ["nome^3", "modalidades^1"], fuzziness: "AUTO" } },
            filter: [
              { term: { ativo: true } },
              { geo_distance: { distance: `${raioKm}km`, localizacao: { lat, lon } } },
            ],
          },
        },
        sort: porDistancia ? [distancia as any] : ["_score", distancia as any],
      }, { requestTimeout: LIMITE_ELASTIC_MS, maxRetries: 0 }), LIMITE_ELASTIC_MS);

      res.json({
        origem: `ELASTICSEARCH (geo_distance, ordem por ${porDistancia ? "distância" : "relevância"})`,
        termo,
        raio_km: raioKm,
        total: resposta.hits.hits.length,
        resultados: resposta.hits.hits.map((hit: any) => ({
          nome: hit._source.nome,
          modalidades: hit._source.modalidades,
          distancia_km: Number(Number(hit.sort[hit.sort.length - 1]).toFixed(2)),
        })),
      });
    } catch (err: any) {
      res.status(503).json({ erro: "Busca indisponível no momento: o ElasticSearch não respondeu.", detalhe: err.message });
    }
  }
}

import { Request, Response } from "express";
import { ObjectId } from "mongodb";
import { getCollection } from "../database/mongo.js";
import { getElasticClient, LIMITE_ELASTIC_MS, LIMITE_ELASTIC_ESCRITA_MS } from "../database/elastic.js";
import { cacheGet, cacheSet, cacheDel, listPush, listPop, listRange, redisDisponivel, LIMITE_REDIS_MS } from "../database/redis.js";
import { comLimite } from "../database/limite.js";
import { montarDocumentoBusca } from "../scripts/seed-elastic.js";

const CHAVE_PENDENTES = "treinna:sync:pendentes";
const TTL_GYM_SEGUNDOS = 300;
const idValido = (id: string) => /^[0-9a-f]{24}$/i.test(id);
// O texto digitado vira parte de uma expressão regular: caracteres especiais são escapados
const escaparRegex = (texto: string) => texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class GymsController {
  static async listarProximas(req: Request, res: Response): Promise<void> {
    try {
      const { lng, lat, distanciaMetros = 5000 } = req.query;

      if (!lng || !lat) {
        res.status(400).json({ erro: "Coordenadas (lng, lat) são obrigatórias." });
        return;
      }

      const col = getCollection("gyms");
      const academias = await col.find({
        ativo: true,
        localizacao: {
          $near: {
            $geometry: {
              type: "Point",
              coordinates: [Number(lng), Number(lat)]
            },
            $maxDistance: Number(distanciaMetros)
          }
        }
      }).toArray();

      res.json(academias);
    } catch (err: any) {
      res.status(500).json({ erro: err.message });
    }
  }

  static async obter(req: Request, res: Response): Promise<void> {
    const t0 = performance.now();
    const tempo = () => `${(performance.now() - t0).toFixed(2)} ms`;
    const { id } = req.params;
    if (!idValido(id)) {
      res.status(400).json({ erro: "ID de academia inválido." });
      return;
    }

    const chave = `treinna:gym:${id}`;
    let redisNoAr = redisDisponivel();

    try {
      if (redisNoAr) {
        try {
          const cached = await comLimite(cacheGet<any>(chave), LIMITE_REDIS_MS);
          if (cached) {
            res.json({ origem: "REDIS (CACHE HIT)", tempo_resposta: tempo(), academia: cached });
            return;
          }
        } catch {
          redisNoAr = false;
        }
      }

      const gym = await getCollection("gyms").findOne({ _id: new ObjectId(id) });
      if (!gym) {
        res.status(404).json({ erro: "Academia não encontrada." });
        return;
      }

      if (!redisNoAr) {
        res.json({ origem: "MONGODB (REDIS FORA DO AR, SEM CACHE)", tempo_resposta: tempo(), academia: gym });
        return;
      }

      await comLimite(cacheSet(chave, gym, TTL_GYM_SEGUNDOS), LIMITE_REDIS_MS).catch(() => {});
      res.json({ origem: "MONGODB (CACHE MISS)", tempo_resposta: tempo(), academia: gym });
    } catch (err: any) {
      res.status(503).json({ erro: "Academia indisponível no momento. Tente novamente em instantes.", detalhe: err.message });
    }
  }

  static async buscar(req: Request, res: Response): Promise<void> {
    const termo = String(req.query.q || "").trim();
    const cidade = String(req.query.cidade || "").trim();
    const precoMax = Number(req.query.preco_max) || null;

    if (!termo) {
      res.status(400).json({ erro: "Informe o texto da busca em ?q=" });
      return;
    }

    const filtros: any[] = [{ term: { ativo: true } }];
    if (cidade) filtros.push({ term: { cidade } });
    if (precoMax) filtros.push({ range: { mensalidade_base: { lte: precoMax } } });

    try {
      // Sem novas tentativas e com limite de tempo: se o ElasticSearch caiu, desiste rápido
      const resposta = await comLimite(getElasticClient().search(
        {
          index: "academias",
          query: {
            bool: {
              must: {
                multi_match: {
                  query: termo,
                  fields: ["nome^3", "modalidades^1"],
                  fuzziness: "AUTO"
                }
              },
              filter: filtros
            }
          }
        },
        { requestTimeout: LIMITE_ELASTIC_MS, maxRetries: 0 }
      ), LIMITE_ELASTIC_MS);

      const resultados = resposta.hits.hits.map((hit: any) => ({
        nome: hit._source.nome,
        modalidades: hit._source.modalidades,
        cidade: hit._source.cidade,
        mensalidade_base: hit._source.mensalidade_base,
        relevancia: hit._score === null ? null : Number(hit._score.toFixed(2)),
      }));

      res.json({
        origem: "ELASTICSEARCH (multi_match com filtros e fuzziness)",
        termo,
        total: resultados.length,
        resultados,
      });
      return;
    } catch {
      // ElasticSearch fora do ar: segue para a busca simples no MongoDB
    }

    try {
      // Os mesmos filtros exatos, agora no MongoDB; o texto vira um $regex sem acento nem erro de digitação
      const regex = { $regex: escaparRegex(termo), $options: "i" };
      const filtro: any = { ativo: true, $or: [{ nome: regex }, { modalidades: regex }] };
      if (cidade) filtro.cidade = cidade;
      if (precoMax) filtro.mensalidade_base = { $lte: precoMax };

      const academias = await getCollection("gyms")
        .find(filtro)
        .project({ _id: 0, nome: 1, modalidades: 1, cidade: 1, mensalidade_base: 1 })
        .limit(20)
        .toArray();

      res.json({
        origem: "MONGODB ($regex, ELASTICSEARCH FORA DO AR)",
        aviso: "Busca simplificada: sem relevância, sem tolerância a erro de digitação e sensível a acentos.",
        termo,
        total: academias.length,
        resultados: academias.map((gym) => ({
          nome: gym.nome,
          modalidades: Array.isArray(gym.modalidades) ? gym.modalidades.join(", ") : gym.modalidades,
          cidade: gym.cidade,
          mensalidade_base: gym.mensalidade_base,
          relevancia: null,
        })),
      });
    } catch (err: any) {
      res.status(503).json({ erro: "Busca indisponível no momento. Tente novamente em instantes.", detalhe: err.message });
    }
  }

  static async atualizar(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!idValido(id)) {
        res.status(400).json({ erro: "ID de academia inválido." });
        return;
      }
      const { nome, ativo, mensalidade_base } = req.body;

      const alteracoes: any = {};
      if (nome !== undefined) alteracoes.nome = String(nome);
      if (ativo !== undefined) alteracoes.ativo = Boolean(ativo);
      if (mensalidade_base !== undefined) alteracoes.mensalidade_base = Number(mensalidade_base);

      if (Object.keys(alteracoes).length === 0) {
        res.status(400).json({ erro: "Informe ao menos um campo: nome, ativo ou mensalidade_base." });
        return;
      }

      const col = getCollection("gyms");
      const gymAtualizada = await col.findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: alteracoes },
        { returnDocument: "after" }
      );

      if (!gymAtualizada) {
        res.status(404).json({ erro: "Academia não encontrada." });
        return;
      }

      // Daqui em diante o MongoDB já gravou: falhas nas cópias não desfazem a alteração
      let redis = "invalidado";
      try {
        if (!redisDisponivel()) throw new Error("Redis fora do ar");
        await comLimite(cacheDel(`treinna:gym:${id}`), LIMITE_REDIS_MS);
      } catch {
        redis = `não invalidado (Redis fora do ar); a cópia antiga expira em até ${TTL_GYM_SEGUNDOS} s`;
      }

      try {
        if (req.query.simular_falha === "elastic") throw new Error("ElasticSearch fora do ar");

        const elastic = getElasticClient();
        await comLimite(elastic.index({
          index: "academias",
          id: gymAtualizada._id.toString(),
          document: montarDocumentoBusca(gymAtualizada),
          refresh: "wait_for",
        }), LIMITE_ELASTIC_ESCRITA_MS);
      } catch (erro: any) {
        let pendencia = "pendência registrada";
        try {
          if (!redisDisponivel()) throw new Error("Redis fora do ar");
          await comLimite(listPush(CHAVE_PENDENTES, gymAtualizada._id.toString()), LIMITE_REDIS_MS);
        } catch {
          pendencia = "pendência NÃO registrada (Redis fora do ar); reindexe com npm run seed:elastic";
        }
        res.status(202).json({
          mongodb: "gravado",
          redis,
          elasticsearch: `falhou (${erro.message}); ${pendencia}`,
        });
        return;
      }

      res.json({ mongodb: "gravado", redis, elasticsearch: "atualizado (1 documento)" });
    } catch (err: any) {
      res.status(503).json({ erro: "Não foi possível atualizar a academia agora.", detalhe: err.message });
    }
  }

  static async listarPendentes(req: Request, res: Response): Promise<void> {
    if (!redisDisponivel()) {
      res.status(503).json({ erro: "Fila de pendências indisponível: o Redis está fora do ar." });
      return;
    }
    try {
      const pendentes = await listRange(CHAVE_PENDENTES);
      res.json({ chave: CHAVE_PENDENTES, total: pendentes.length, pendentes });
    } catch (err: any) {
      res.status(503).json({ erro: "Fila de pendências indisponível no momento.", detalhe: err.message });
    }
  }

  static async reprocessar(req: Request, res: Response): Promise<void> {
    if (!redisDisponivel()) {
      res.status(503).json({ erro: "Fila de pendências indisponível: o Redis está fora do ar." });
      return;
    }
    try {
      const reprocessadas: string[] = [];
      let id: string | null;

      while ((id = await listPop(CHAVE_PENDENTES)) !== null) {
        if (!idValido(id)) continue;
        const gym = await getCollection("gyms").findOne({ _id: new ObjectId(id) });
        if (!gym) continue;

        try {
          const elastic = getElasticClient();
          await elastic.index({
            index: "academias",
            id: gym._id.toString(),
            document: montarDocumentoBusca(gym),
            refresh: "wait_for",
          });
          reprocessadas.push(gym.nome);
        } catch {
          await listPush(CHAVE_PENDENTES, id, "left");
          break;
        }
      }

      res.json({ reprocessadas_total: reprocessadas.length, academias_recuperadas: reprocessadas });
    } catch (err: any) {
      res.status(503).json({ erro: "Não foi possível reprocessar agora.", detalhe: err.message });
    }
  }
}

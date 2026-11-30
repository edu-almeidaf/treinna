import { Request, Response } from "express";
import { ObjectId } from "mongodb";
import { getCollection } from "../database/mongo.js";
import { cacheGet, cacheSet, cacheDel, redisDisponivel, LIMITE_REDIS_MS } from "../database/redis.js";
import { comLimite } from "../database/limite.js";

const CHAVE_CACHE = "treinna:plans:todos";
const TTL_SEGUNDOS = 300;

export class PlansController {
  static async listar(req: Request, res: Response): Promise<void> {
    const t0 = performance.now();
    const tempo = () => `${(performance.now() - t0).toFixed(2)} ms`;
    let redisNoAr = redisDisponivel();

    try {
      if (redisNoAr) {
        try {
          const cached = await comLimite(cacheGet<any[]>(CHAVE_CACHE), LIMITE_REDIS_MS);
          if (cached) {
            res.json({ origem: "REDIS (CACHE HIT)", tempo_resposta: tempo(), total: cached.length, planos: cached });
            return;
          }
        } catch {
          // O Redis caiu no meio da requisição: segue para o MongoDB sem cache
          redisNoAr = false;
        }
      }

      const col = getCollection("plans");
      const planos = await col.find().sort({ preco: 1 }).toArray();

      if (!redisNoAr) {
        res.json({ origem: "MONGODB (REDIS FORA DO AR, SEM CACHE)", tempo_resposta: tempo(), total: planos.length, planos });
        return;
      }

      // Gravar no cache é um extra: se falhar, o cliente recebe os planos do mesmo jeito
      await comLimite(cacheSet(CHAVE_CACHE, planos, TTL_SEGUNDOS), LIMITE_REDIS_MS).catch(() => {});
      res.json({ origem: "MONGODB (CACHE MISS)", tempo_resposta: tempo(), total: planos.length, planos });
    } catch (err: any) {
      // Só chega aqui se o MongoDB, a fonte da verdade, falhar
      res.status(503).json({ erro: "Planos indisponíveis no momento. Tente novamente em instantes.", detalhe: err.message });
    }
  }

  static async atualizarPreco(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { preco } = req.body;

      if (!ObjectId.isValid(id) || id.length !== 24) {
        res.status(400).json({ erro: "ID de plano inválido." });
        return;
      }
      if (!preco) {
        res.status(400).json({ erro: "Campo 'preco' é obrigatório." });
        return;
      }

      const col = getCollection("plans");
      const resultado = await col.updateOne(
        { _id: new ObjectId(id) },
        { $set: { preco: Number(preco) } }
      );

      if (resultado.matchedCount === 0) {
        res.status(404).json({ erro: "Plano não encontrado." });
        return;
      }

      let cache = "invalidado";
      try {
        if (!redisDisponivel()) throw new Error("Redis fora do ar");
        await comLimite(cacheDel(CHAVE_CACHE), LIMITE_REDIS_MS);
      } catch {
        cache = `não invalidado (Redis fora do ar); a cópia antiga expira em até ${TTL_SEGUNDOS} s`;
      }

      res.json({ mensagem: "Preço atualizado com sucesso no MongoDB!", cache });
    } catch (err: any) {
      res.status(503).json({ erro: "Não foi possível atualizar o preço agora.", detalhe: err.message });
    }
  }
}

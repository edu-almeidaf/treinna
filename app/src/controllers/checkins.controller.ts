import { Request, Response } from "express";
import { ObjectId, MongoWriteConcernError } from "mongodb";
import { getCollection } from "../database/mongo.js";
import { zsetIncr, redisDisponivel, LIMITE_REDIS_MS } from "../database/redis.js";
import { comLimite } from "../database/limite.js";

const CHAVE_RANKING = "treinna:ranking:gyms";
// O aluno precisa estar a até 200 m da academia para fazer o check-in
const DISTANCIA_MAXIMA_CHECKIN_M = 200;
// Check-in é dado que não pode ser perdido: só confirma depois que a maioria dos nós gravou
const ESCRITA_CRITICA = { writeConcern: { w: "majority" as const, wtimeout: 5000 } };
const idValido = (id: unknown) => typeof id === "string" && /^[0-9a-f]{24}$/i.test(id);
const LIMITE_HISTORICO = 20;

// O MongoDB do ambiente é um nó só, que sempre confirma a maioria. Para demonstrar o
// tratamento, ?simular_falha=confirmacao grava de verdade e depois lança o mesmo erro
// que o driver lança quando a maioria não confirma a tempo (Módulo 10, experimento 3).
function simularFalhaDeConfirmacao(req: Request) {
  if (req.query.simular_falha !== "confirmacao") return;
  throw new MongoWriteConcernError({
    writeConcernError: { code: 64, codeName: "WriteConcernFailed", errmsg: "waiting for replication timed out (simulado)" },
  } as any);
}

export class CheckinsController {
  /**
   * GET /api/checkins/user/:id
   * A tela "Meus check-ins": os 20 mais recentes do aluno. É a consulta mais frequente do app
   * (aberta a cada treino) e a que usa o índice { user_id: 1, data_hora: -1 }.
   */
  static async historicoUsuario(req: Request, res: Response): Promise<void> {
    if (!idValido(req.params.id)) {
      res.status(400).json({ erro: "ID de aluno inválido." });
      return;
    }
    try {
      const col = getCollection("checkins");
      const checkins = await col
        .find({ user_id: new ObjectId(req.params.id) }, { projection: { carga: 0 } })
        .sort({ data_hora: -1 })
        .limit(LIMITE_HISTORICO)
        .toArray();

      res.json(checkins);
    } catch (err: any) {
      res.status(503).json({ erro: "Histórico indisponível no momento. Tente novamente em instantes.", detalhe: err.message });
    }
  }

  /**
   * POST /api/checkins
   * Body: { "user_id": "...", "gym_id": "...", "lat": -25.3953, "lon": -51.4628 }
   */
  static async criar(req: Request, res: Response): Promise<void> {
    const { user_id, gym_id, lat, lon } = req.body ?? {};
    if (!idValido(user_id) || !idValido(gym_id) || lat === undefined || lon === undefined
      || Number.isNaN(Number(lat)) || Number.isNaN(Number(lon))) {
      res.status(400).json({ erro: "Informe 'user_id', 'gym_id' (ObjectId) e a posição do aluno em 'lat' e 'lon'." });
      return;
    }

    try {
      const usuario = await getCollection("users").findOne({ _id: new ObjectId(user_id) }, { projection: { nome: 1 } });
      if (!usuario) {
        res.status(404).json({ erro: "Aluno não encontrado." });
        return;
      }

      // A academia precisa estar ativa e a até 200 m do aluno ($near usa o índice 2dsphere)
      const gym = await getCollection("gyms").findOne({
        _id: new ObjectId(gym_id),
        ativo: true,
        localizacao: {
          $near: {
            $geometry: { type: "Point", coordinates: [Number(lon), Number(lat)] },
            $maxDistance: DISTANCIA_MAXIMA_CHECKIN_M,
          },
        },
      });
      if (!gym) {
        const existe = await getCollection("gyms").countDocuments({ _id: new ObjectId(gym_id), ativo: true });
        res.status(existe ? 422 : 404).json({
          erro: existe
            ? `Check-in recusado: você precisa estar a até ${DISTANCIA_MAXIMA_CHECKIN_M} m da academia.`
            : "Academia não encontrada ou inativa.",
        });
        return;
      }

      // O _id é gerado aqui para a resposta ter o número do check-in mesmo sem a confirmação da maioria
      const checkin = {
        _id: new ObjectId(),
        user_id: usuario._id,
        gym: { gym_id: gym._id, nome: gym.nome },
        data_hora: new Date(),
        status: "pendente",
      };

      try {
        await getCollection("checkins").insertOne(checkin, ESCRITA_CRITICA);
        simularFalhaDeConfirmacao(req);
      } catch (err: any) {
        if (err instanceof MongoWriteConcernError) {
          // O check-in FOI gravado no primário; só não deu para esperar as cópias.
          res.status(202).json({
            gravado: true,
            confirmacao: "sem confirmação da maioria dos nós",
            checkin_id: checkin._id,
            aviso: "Não repita o check-in: ele já foi registrado e seria duplicado.",
          });
          return;
        }
        throw err;
      }

      res.status(201).json({
        gravado: true,
        confirmacao: "maioria dos nós (writeConcern majority)",
        checkin_id: checkin._id,
        academia: gym.nome,
        status: checkin.status,
      });
    } catch (err: any) {
      res.status(503).json({ erro: "Não foi possível registrar o check-in agora. Tente novamente.", detalhe: err.message });
    }
  }

  static async validarAcesso(req: Request, res: Response): Promise<void> {
    try {
      if (!ObjectId.isValid(req.params.id) || req.params.id.length !== 24) {
        res.status(400).json({ erro: "ID de check-in inválido." });
        return;
      }

      const col = getCollection("checkins");
      const checkin = await col.findOne({ _id: new ObjectId(req.params.id) });

      if (!checkin) {
        res.status(404).json({ erro: "Check-in não encontrado." });
        return;
      }

      if (checkin.status === "validado") {
        res.json({ mensagem: "Check-in já estava validado.", ranking: "inalterado" });
        return;
      }

      // A validação define o repasse para a academia: também é escrita crítica
      let mongodb = "gravado";
      try {
        await col.updateOne({ _id: checkin._id }, { $set: { status: "validado" } }, ESCRITA_CRITICA);
      } catch (err: any) {
        if (!(err instanceof MongoWriteConcernError)) throw err;
        mongodb = "gravado (sem confirmação da maioria dos nós)";
      }

      // O ranking é uma cópia derivada: falha no Redis não desfaz a validação.
      let ranking = "incrementado (+1)";
      try {
        if (!redisDisponivel()) throw new Error("Redis fora do ar");
        await comLimite(zsetIncr(CHAVE_RANKING, checkin.gym.nome, 1), LIMITE_REDIS_MS);
      } catch (erro: any) {
        ranking = `falhou (${erro.message})`;
      }

      res.json({ mensagem: "Acesso validado com sucesso!", mongodb, ranking });
    } catch (err: any) {
      res.status(503).json({ erro: "Não foi possível validar o acesso agora.", detalhe: err.message });
    }
  }
}

import { connectMongo, getCollection, closeMongo } from "../database/mongo.js";
import { EMAIL_ALUNO_TESTE } from "./seed-carga.js";

/**
 * Mostra o resumo do explain("executionStats") da consulta escolhida no Checkpoint 3:
 * os 20 check-ins mais recentes de um aluno (GET /api/checkins/user/:id).
 * Uso: docker exec nosql_app npm run -s explain
 * Rode antes e depois de criar o índice e compare.
 */
async function explicar() {
  await connectMongo();
  const aluno = await getCollection("users").findOne({ email: EMAIL_ALUNO_TESTE });
  if (!aluno) throw new Error("Aluno da carga não encontrado: rode npm run seed:carga.");

  const plano: any = await getCollection("checkins")
    .find({ user_id: aluno._id })
    .sort({ data_hora: -1 })
    .limit(20)
    .explain("executionStats");

  // As etapas vêm aninhadas (a última executada por fora); lê de dentro para fora
  const etapas: string[] = [];
  let etapa = plano.queryPlanner.winningPlan.queryPlan ?? plano.queryPlanner.winningPlan;
  while (etapa) {
    etapas.unshift(etapa.stage);
    etapa = etapa.inputStage;
  }
  const indices = (await getCollection("checkins").indexes()).map((i) => i.name);
  const stats = plano.executionStats;

  console.log(`consulta    checkins.find({ user_id: <${aluno.nome}> }).sort({ data_hora: -1 }).limit(20)`);
  console.log(`índices     ${indices.join(", ")}`);
  console.log(`etapas      ${etapas.join(" → ")}`);
  console.log(`examinados  ${stats.totalDocsExamined} documentos (${stats.totalKeysExamined} chaves de índice)`);
  console.log(`devolvidos  ${stats.nReturned}`);
  console.log(`tempo       ${stats.executionTimeMillis} ms`);

  await closeMongo();
}

explicar().catch((err) => {
  console.error("Erro no explain:", err.message);
  process.exit(1);
});

import { connectMongo, getCollection, closeMongo } from "../database/mongo.js";

const TOTAL_ALUNOS = 1_000;
const TOTAL_CHECKINS = 200_000;
const LOTE = 10_000;
// Aluno da carga usado no explain() e no benchmark do CHECKPOINT_3.md
export const EMAIL_ALUNO_TESTE = "aluno.0001@carga.treinna";
// Índice da consulta "histórico de check-ins do aluno": filtro (user_id) e depois ordenação (data_hora)
export const INDICE_HISTORICO = { user_id: 1, data_hora: -1 } as const;

const NOMES = ["Ana", "Bruno", "Carla", "Diego", "Elisa", "Fabio", "Gabi", "Heitor", "Isabela", "João",
  "Karina", "Lucas", "Marina", "Nicolas", "Olivia", "Paulo", "Rafael", "Sofia", "Tiago", "Vitor"];
const SOBRENOMES = ["Silva", "Costa", "Mendes", "Souza", "Oliveira", "Pereira", "Lima", "Gomes", "Ribeiro", "Alves",
  "Rocha", "Dias", "Barbosa", "Martins", "Araujo", "Teixeira", "Moraes", "Cardoso", "Nunes", "Ramos",
  "Freitas", "Lopes", "Castro", "Pinto", "Moreira", "Correia", "Batista", "Vieira", "Machado", "Campos",
  "Farias", "Duarte", "Rezende", "Antunes", "Fonseca", "Prado", "Siqueira", "Xavier", "Leite", "Melo",
  "Novak", "Fernandes", "Almeida", "Lorenzo", "Bueno", "Camargo", "Pires", "Tavares", "Brito", "Sales"];

// Gerador de números com semente fixa (mulberry32): a carga é sempre a mesma, em qualquer máquina.
function sorteador(semente: number) {
  let estado = semente >>> 0;
  return () => {
    estado = (estado + 0x6d2b79f5) >>> 0;
    let t = estado;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Carga de teste do Checkpoint 3: 1.000 alunos e 200 mil check-ins de um ano,
 * gravados nas coleções reais (users e checkins), marcados com { carga: true }.
 * - Os check-ins da carga são históricos: só "validado" ou "cancelado". Os check-ins
 *   pendentes do init/mongo-init.js continuam sendo os únicos pendentes.
 * - Se a carga já está lá, não grava de novo (use --recriar para apagar e gravar).
 * - No fim, garante o índice da consulta do histórico (a menos que receba --sem-indice).
 */
export async function seedCarga(recriar = false, criarIndice = true) {
  await connectMongo();
  const users = getCollection("users");
  const checkins = getCollection("checkins");

  if (recriar) {
    await checkins.deleteMany({ carga: true });
    await users.deleteMany({ carga: true });
  }

  if ((await checkins.countDocuments({ carga: true })) === TOTAL_CHECKINS) {
    console.log(`[Carga] Os ${TOTAL_CHECKINS.toLocaleString("pt-BR")} check-ins de teste já existem; nada a gravar (use --recriar para gravar de novo).`);
  } else {
    await checkins.deleteMany({ carga: true });
    await users.deleteMany({ carga: true });

    const gyms = await getCollection("gyms").find({}, { projection: { nome: 1 } }).toArray();
    const planos = await getCollection("plans").find({}, { projection: { _id: 1 } }).toArray();
    if (gyms.length === 0 || planos.length === 0) throw new Error("Rode o init/mongo-init.js antes: faltam academias ou planos.");

    const aleatorio = sorteador(2026);
    const sortear = <T>(lista: T[]) => lista[Math.floor(aleatorio() * lista.length)];

    const alunos = Array.from({ length: TOTAL_ALUNOS }, (_, i) => {
      const numero = String(i + 1).padStart(4, "0");
      return {
        nome: `${NOMES[i % NOMES.length]} ${SOBRENOMES[Math.floor(i / NOMES.length) % SOBRENOMES.length]}`,
        email: `aluno.${numero}@carga.treinna`,
        telefone: `4298888${numero}`,
        plano_id: sortear(planos)._id,
        data_cadastro: new Date("2025-10-01T00:00:00Z"),
        carga: true,
      };
    });
    const { insertedIds } = await users.insertMany(alunos);
    const idsAlunos = Object.values(insertedIds);

    const inicio = new Date("2025-11-01T00:00:00Z").getTime();
    const umAno = 365 * 24 * 60 * 60 * 1000;

    for (let n = 0; n < TOTAL_CHECKINS; n += LOTE) {
      const lote = [];
      for (let i = n; i < n + LOTE; i++) {
        const gym = sortear(gyms);
        lote.push({
          user_id: sortear(idsAlunos),
          gym: { gym_id: gym._id, nome: gym.nome },
          data_hora: new Date(inicio + Math.floor(aleatorio() * umAno)),
          status: aleatorio() < 0.92 ? "validado" : "cancelado",
          carga: true,
        });
      }
      await checkins.insertMany(lote);
    }
    console.log(`[Carga] ${TOTAL_ALUNOS.toLocaleString("pt-BR")} alunos e ${TOTAL_CHECKINS.toLocaleString("pt-BR")} check-ins gravados.`);
  }

  if (criarIndice) {
    await checkins.createIndex(INDICE_HISTORICO);
    // { user_id: 1 } é prefixo do índice composto: atende as mesmas consultas e só custaria escrita
    const existentes = await checkins.indexes();
    if (existentes.some((i) => i.name === "user_id_1")) await checkins.dropIndex("user_id_1");
    console.log("[Carga] Índice { user_id: 1, data_hora: -1 } em checkins garantido.");
  }

  await closeMongo();
}

if (process.argv[1] && process.argv[1].includes("seed-carga")) {
  seedCarga(process.argv.includes("--recriar"), !process.argv.includes("--sem-indice")).catch((err) => {
    console.error("Erro ao gravar a carga de teste:", err);
    process.exit(1);
  });
}

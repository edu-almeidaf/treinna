import { MongoClient, Db, Collection, Document } from "mongodb";
import dotenv from "dotenv";

dotenv.config();

const uri = process.env.MONGO_URI || "mongodb://root:root@localhost:27017";
const dbName = process.env.MONGO_DB_NAME || "treinna";

let client: MongoClient | null = null;
let database: Db | null = null;

export async function connectMongo(): Promise<Db> {
  if (!client) {
    const novoCliente = new MongoClient(uri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 5000,
    });
    // Só guarda o cliente depois de conectar: se falhar, a próxima chamada tenta de novo
    await novoCliente.connect();
    client = novoCliente;
    database = client.db(dbName);
    console.log(`[MongoDB] Conectado com sucesso ao banco '${dbName}'!`);
  }
  return database!;
}

// Tenta conectar até o MongoDB responder. Usado na subida da API, que pode
// ficar pronta antes do banco: enquanto isso, as rotas respondem 503.
export async function connectMongoComRetentativa(intervaloMs = 3000): Promise<void> {
  for (;;) {
    try {
      await connectMongo();
      return;
    } catch (err: any) {
      console.error(`[MongoDB] Sem conexão (${err.message}). Nova tentativa em ${intervaloMs / 1000} s.`);
      await new Promise((r) => setTimeout(r, intervaloMs));
    }
  }
}

export function getDb(): Db {
  if (!database) {
    throw new Error("MongoDB não inicializado. Chame connectMongo() antes de acessar o banco.");
  }
  return database;
}

export function getCollection<T extends Document = Document>(name: string): Collection<T> {
  return getDb().collection<T>(name);
}

export async function closeMongo(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    database = null;
    console.log("[MongoDB] Conexão encerrada.");
  }
}

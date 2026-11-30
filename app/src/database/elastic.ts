import { Client } from "@elastic/elasticsearch";
import dotenv from "dotenv";

dotenv.config();

const node = process.env.ELASTICSEARCH_NODE || "http://localhost:9200";

// Tempo máximo de espera nas rotas que precisam responder mesmo com o ElasticSearch fora do ar
export const LIMITE_ELASTIC_MS = 1500;
// A escrita sincronizada espera o refresh do índice (refresh: "wait_for", até ~1 s)
export const LIMITE_ELASTIC_ESCRITA_MS = 3000;

let elasticClient: Client | null = null;

export function getElasticClient(): Client {
  if (!elasticClient) {
    elasticClient = new Client({
      node,
      maxRetries: 3,
      requestTimeout: 5000,
    });
  }
  return elasticClient;
}

export async function connectElastic(): Promise<Client> {
  const client = getElasticClient();
  try {
    const health = await client.cluster.health({});
    console.log(`[Elasticsearch] Conectado com sucesso! Status do cluster: ${health.status}`);
  } catch (err: any) {
    console.warn(`[Elasticsearch] Aviso: Cluster não respondeu no startup (${err.message}). Verifique se o container está rodando.`);
  }
  return client;
}

export async function closeElastic(): Promise<void> {
  if (elasticClient) {
    await elasticClient.close();
    elasticClient = null;
    console.log("[Elasticsearch] Conexão encerrada.");
  }
}

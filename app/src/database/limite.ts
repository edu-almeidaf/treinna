// Desiste de uma operação que demora mais do que o limite. Serve para qualquer banco:
// o cliente do Redis e o do ElasticSearch podem ficar esperando um servidor que caiu
// (fila de reconexão, resolução de nome do container parado), e a rota não pode travar junto.
export function comLimite<T>(operacao: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const limite = new Promise<never>((_, rejeitar) => {
    timer = setTimeout(() => rejeitar(new Error(`sem resposta em ${ms} ms`)), ms);
  });
  return Promise.race([operacao, limite]).finally(() => clearTimeout(timer));
}

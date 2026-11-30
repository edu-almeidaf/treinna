# Checkpoint 3 — Treinna (App de Check-in em Academias)
**Disciplina:** Banco de Dados NoSQL (TSI34E-TSI4) — UTFPR Câmpus Guarapuava  
**Professor:** Prof. Marcelo Marcos Vichar Junior  
**Alunos:** Ana Clara Novak, Eduardo de Almeida Fernandes, Matheus Lorenzo Siqueira  

Este Checkpoint é construído sobre o [Checkpoint 2](CHECKPOINT_2.md): cache, ranking no Redis, busca e escrita sincronizada continuam valendo. O ambiente sobe do zero com `./iniciar.sh`, que também carrega as coordenadas e cria os índices (`npm run seed` dentro do container da aplicação).

---

## 1. Localização

### O que tem localização no Treinna

| O quê | Fica parado ou se move? | Banco | Formato | Por quê |
| :--- | :--- | :--- | :--- | :--- |
| **Academia parceira** (endereço) | Parado | MongoDB (`gyms.localizacao`), fonte da verdade | GeoJSON `{ type: "Point", coordinates: [longitude, latitude] }` + índice `2dsphere` | É cadastro: muda só quando a academia muda de endereço. A busca "academias perto de mim" é a pergunta principal do app. |
| **Academia parceira** (cópia para busca) | Parado | Elasticsearch (`academias.localizacao`) | `geo_point` `{ lat, lon }` | Permite juntar texto digitado ("crossfit") e distância na mesma consulta. É copiada do MongoDB pelo `seed-elastic` e pela escrita sincronizada do Checkpoint 2. |
| **Personal trainer parceiro** (posição atual) | Se move | Redis (`treinna:geo:personais`, GEO) | `GEOADD` com longitude e latitude | Personais que atendem fora da academia (em casa ou ao ar livre) mandam a posição a cada poucos segundos. Gravar isso no MongoDB a cada movimento seria escrita em disco sem necessidade; se a posição se perder, a próxima atualização a refaz. |
| **Aluno** (posição de quem pergunta) | Se move | Nenhum | Parâmetros `lat` e `lon` da requisição | É usada só para responder a pergunta e não é gravada (localização é dado pessoal, LGPD). |

> **Ordem dos números:** o GeoJSON (MongoDB) e o `GEOADD` (Redis) recebem **longitude primeiro**; o `geo_point` do Elasticsearch recebe `{ lat, lon }`. A conversão fica em um único lugar, `montarDocumentoBusca()` em `app/src/scripts/seed-elastic.ts`.

### Onde está no código

* **Coordenadas das academias:** `init/mongo-init.js` grava `localizacao` em GeoJSON em todas as academias.
* **Índice `2dsphere`:** `app/src/scripts/seed-geo.ts` executa `db.gyms.createIndex({ localizacao: "2dsphere" })`. O `./iniciar.sh` roda `npm run seed` (`seed:geo` e depois `seed:elastic`), então o índice existe mesmo em um volume antigo do MongoDB. O mesmo script carrega a posição inicial dos personais (`init/geo-init.json`) no Redis.
* **Mapping do Elasticsearch:** `init/elastic-init.json` tem `"localizacao": { "type": "geo_point" }`.
* **Rotas** (`app/src/controllers/perto.controller.ts`, todas recebem a posição de quem pergunta em `?lat=&lon=` e o raio em `?raio_km=`):

| Rota | Banco | Como responde |
| :--- | :--- | :--- |
| `GET /api/perto/academias` | MongoDB | `$near` com `$maxDistance` (em metros) sobre o índice `2dsphere`, só academias `ativo: true`. O `$near` já devolve **do mais perto para o mais longe**; a distância em km é calculada só para exibição. |
| `GET /api/perto/personais` | Redis | `GEOSEARCH treinna:geo:personais FROMLONLAT <lon> <lat> BYRADIUS <raio> km ASC WITHDIST`. |
| `PATCH /api/perto/personais/:nome` | Redis | `GEOADD` com a nova posição (o personal se moveu). |
| `GET /api/perto/academias/busca?q=` | Elasticsearch | `multi_match` com `fuzziness` (como no Checkpoint 2) mais o filtro `geo_distance`; `ordem=distancia` ordena por `_geo_distance`. |

Quem filtra e ordena é sempre o banco: o `$near` no MongoDB, o `ASC` do `GEOSEARCH` no Redis e o `_geo_distance` no Elasticsearch. Uma academia inativa (Studio Pilates Zen, a 0,72 km do ponto de teste) fica fora da resposta mesmo estando dentro do raio.

---

## 2. O Sistema com um Banco Fora do Ar

O MongoDB é a fonte da verdade; o Redis e o Elasticsearch guardam cópias. Por isso a regra é: **se cair uma cópia, a rota responde pela fonte; se cair a fonte, a rota responde 503 com mensagem clara**.

| Banco fora do ar | O que o usuário vê | Rotas |
| :--- | :--- | :--- |
| **Redis** | Os planos e a tela da academia continuam aparecendo, lidos direto do MongoDB, com `origem: "MONGODB (REDIS FORA DO AR, SEM CACHE)"`, em poucos milissegundos. O ranking e os personais por perto, que só existem no Redis, respondem **503** na hora. | `GET /api/plans`, `GET /api/gyms/:id` (leitura); `GET /api/gyms/ranking/top`, `GET /api/perto/personais` (503) |
| **Elasticsearch** | A busca continua respondendo, com uma busca simples no MongoDB e um `aviso`: sem relevância, sem tolerância a erro de digitação e sensível a acentos. A busca por texto e distância, que depende do `geo_distance`, responde **503**. | `GET /api/gyms/search` (busca simples); `GET /api/perto/academias/busca` (503) |
| **MongoDB** | **503** com mensagem clara (`"Planos indisponíveis no momento. Tente novamente em instantes."`). Nada é inventado a partir das cópias, exceto o que já estava em cache. | Todas as rotas que leem ou gravam a fonte da verdade |

### 2.1. Redis fora do ar (`app/src/controllers/plans.controller.ts` e `gyms.controller.ts`)

A rota de cache do Checkpoint 2 (`GET /api/plans`) segue o *cache-aside*, mas trata o cache como **opcional**:

1. **Não espera um Redis que caiu.** O cliente `ioredis` guarda os comandos em uma fila enquanto tenta reconectar, então um `GET` comum ficaria parado até estourar as tentativas (em torno de 1 s) e terminaria em erro 500. A função `redisDisponivel()` (`app/src/database/redis.ts`) olha o estado da conexão (`status === "ready"`) e, se o Redis não está pronto, a rota nem tenta usar o cache.
2. **Não trava no meio do caminho.** Se o Redis cair durante a requisição, cada comando tem limite de 300 ms (`comLimite()` em `app/src/database/limite.ts`); passou disso, a rota desiste do cache e lê do MongoDB.
3. **Gravar no cache é um extra.** O `SET` depois do *cache miss* tem `.catch(() => {})`: se falhar, o cliente recebe os dados do mesmo jeito.
4. **Só o MongoDB derruba a rota**, com 503.

O mesmo vale para `GET /api/gyms/:id`. Na escrita sincronizada (`PATCH /api/gyms/:id` e `PATCH /api/plans/:id/preco`), se o Redis estiver fora, a resposta avisa que o cache **não foi invalidado**. Isso importa porque o Redis grava em disco (`--appendonly yes`): quando ele volta, a chave antiga volta junto, com o TTL que restava. A cópia desatualizada some em até 300 s (o TTL), e não para sempre.

### 2.2. Elasticsearch fora do ar (`GymsController.buscar`)

1. A busca do Checkpoint 2 é feita com `maxRetries: 0` e limite de 1,5 s (`LIMITE_ELASTIC_MS`). O limite é aplicado também com `comLimite()` porque, com o container parado, o nome `elasticsearch` deixa de existir na rede do Docker e a resolução do nome leva 5 s, tempo que o `requestTimeout` do cliente não cobre.
2. Se o Elasticsearch não responde, a rota faz uma busca simples no MongoDB: `$regex` (sem diferenciar maiúsculas) no `nome` ou nas `modalidades`, **com os mesmos filtros exatos** (`ativo: true`, `cidade` e `preco_max`), e devolve o campo `aviso`. O texto digitado é escapado antes de virar expressão regular.
3. Se o MongoDB também falhar, a resposta é 503.

A escrita sincronizada continua como no Checkpoint 2: com o Elasticsearch fora, o MongoDB grava, o ID vai para a fila `treinna:sync:pendentes` e a resposta é 202. Se o Redis também estiver fora, a resposta avisa que a pendência **não** foi registrada e que o índice precisa ser refeito com `npm run seed:elastic`.

### 2.3. MongoDB fora do ar

Todas as rotas que dependem da fonte da verdade capturam o erro do driver e respondem **503**. A espera é a do `serverSelectionTimeoutMS` do cliente (5 s). Na subida, a API não depende mais do MongoDB estar pronto: `connectMongoComRetentativa()` (`app/src/database/mongo.ts`) tenta de 3 em 3 s em segundo plano; enquanto isso, as rotas respondem 503, e quando o banco volta, voltam a responder sem reiniciar a aplicação.

---

## 3. Escrita Crítica

| Não pode ser perdido | Pode atrasar ou ser refeito |
| :--- | :--- |
| **Check-in** (`checkins`): é o registro de acesso do aluno e a base do repasse financeiro para a academia. | **Cache** dos planos e das academias (Redis): é refeito no próximo *cache miss*. |
| **Validação do check-in na catraca** (`status: "validado"`): é o que define que o repasse é devido. | **Ranking** de frequência (Redis ZSet): é derivado dos check-ins validados e pode ser recalculado a partir deles. |
| **Cadastro e plano do aluno** (`users`): define o que ele pode acessar e quanto paga. | **Índice de busca** (Elasticsearch): é reconstruído do MongoDB com `npm run seed:elastic`. |
| **Planos e preços** (`plans`): base da cobrança. | **Fila de pendências** (`treinna:sync:pendentes`): se se perder, um `seed:elastic` refaz o índice inteiro. |
| **Avaliações** (`reviews`): conteúdo escrito pelo aluno, que não tem de onde ser recriado. | **Posição dos personais** (Redis GEO): a próxima atualização do app do personal, em segundos, a refaz. |

### No código (`app/src/controllers/checkins.controller.ts`)

**`POST /api/checkins`** registra a entrada do aluno na academia:

1. Confere se o aluno existe e se a academia está ativa **e a até 200 m da posição enviada** (`$near` com `$maxDistance: 200`, usando o índice `2dsphere` da Seção 1). Longe demais, responde 422.
2. Grava com **`writeConcern: { w: "majority", wtimeout: 5000 }` explícito**: o MongoDB só confirma depois que a maioria dos nós do replica set tem o check-in. Com um nó só (o ambiente de desenvolvimento), a maioria é ele mesmo; em produção, um check-in confirmado assim não se perde se o primário cair logo depois.
3. **`MongoWriteConcernError` não é "não gravou".** Esse erro significa que o primário gravou, mas a confirmação da maioria não chegou dentro do `wtimeout` (Módulo 10, experimento 3: o documento aparece na coleção mesmo com o erro). A rota responde **202** com `gravado: true`, o número do check-in e o aviso para **não repetir** o check-in, que seria duplicado. O `_id` é gerado antes do `insertOne` justamente para poder ser devolvido nesse caso.
4. Qualquer outro erro (MongoDB fora do ar, por exemplo) significa que o check-in **não** foi gravado: a resposta é 503, pedindo para tentar de novo.

**`PATCH /api/checkins/:id/validar`** usa o mesmo `writeConcern` e o mesmo tratamento: se a confirmação da maioria não vier, a validação continua valendo (o ranking é incrementado e a resposta indica `gravado (sem confirmação da maioria dos nós)`).

> **Como demonstrar o erro de confirmação:** o MongoDB do ambiente é um nó só e sempre confirma a maioria. Com `?simular_falha=confirmacao`, a rota grava o check-in de verdade e, em seguida, lança o mesmo `MongoWriteConcernError` que o driver lança quando a maioria não confirma, para exercitar o tratamento (mesma ideia do `?simular_falha=elastic` do Checkpoint 2).

---

## 5. Roteiro de Demonstração

Ambiente executado com `./iniciar.sh` em uma máquina limpa. Todos os comandos usam a posição de um aluno no Centro de Guarapuava:

```bash
P="lat=-25.3935&lon=-51.4620"
```

### 5.1. Busca por raio (MongoDB, dois raios)
```bash
curl -s "http://localhost:3400/api/perto/academias?$P&raio_km=0.5" | jq -c '{total, academias: [.academias[] | {nome, distancia_km}]}'
curl -s "http://localhost:3400/api/perto/academias?$P&raio_km=1.5" | jq -c '{total, academias: [.academias[] | {nome, distancia_km}]}'
```
*Saída Esperada:*
```
{"total":2,"academias":[{"nome":"Uplay Guarapuava","distancia_km":0.22},{"nome":"Ironberg Guarapuava","distancia_km":0.49}]}
{"total":4,"academias":[{"nome":"Uplay Guarapuava","distancia_km":0.22},{"nome":"Ironberg Guarapuava","distancia_km":0.49},{"nome":"Crossfit Guarapuava","distancia_km":0.75},{"nome":"Academia Flex","distancia_km":1.24}]}
```
Com o raio maior entram a Crossfit e a Flex, sempre do mais perto para o mais longe. O Studio Pilates Zen (0,72 km) não aparece porque está inativo.

### 5.2. Personais perto e o personal que se move (Redis GEO)
```bash
curl -s "http://localhost:3400/api/perto/personais?$P&raio_km=1" | jq -c '.personais'
curl -s -X PATCH "http://localhost:3400/api/perto/personais/Renata" -H "Content-Type: application/json" -d '{"lat": -25.3950, "lon": -51.4610}' | jq -c .
curl -s "http://localhost:3400/api/perto/personais?$P&raio_km=1" | jq -c '.personais'
```
*Saída Esperada:*
```
[{"nome":"Bruna","distancia_km":0.0749},{"nome":"Caio","distancia_km":0.4593},{"nome":"Daniela","distancia_km":0.682}]
{"personal":"Renata","nova_posicao":{"lat":-25.395,"lon":-51.461}}
[{"nome":"Bruna","distancia_km":0.0749},{"nome":"Renata","distancia_km":0.1948},{"nome":"Caio","distancia_km":0.4593},{"nome":"Daniela","distancia_km":0.682}]
```
A Renata estava a mais de 3 km; depois do `GEOADD` ela entra em 2º lugar. Para voltar às posições iniciais: `docker exec nosql_app npm run seed:geo`.

### 5.3. Texto digitado e distância (Elasticsearch `geo_distance`)
```bash
curl -s "http://localhost:3400/api/perto/academias/busca?q=musculacao&$P&raio_km=1" | jq -c '.resultados | map({nome, distancia_km})'
curl -s "http://localhost:3400/api/perto/academias/busca?q=musculacao&$P&raio_km=1&ordem=distancia" | jq -c '.resultados | map({nome, distancia_km})'
```
*Saída Esperada:*
```
[{"nome":"Ironberg Guarapuava","distancia_km":0.49},{"nome":"Uplay Guarapuava","distancia_km":0.22}]
[{"nome":"Uplay Guarapuava","distancia_km":0.22},{"nome":"Ironberg Guarapuava","distancia_km":0.49}]
```
Por relevância, a Ironberg vem primeiro (tem menos modalidades, então "musculação" pesa mais nela); por distância, a Uplay passa à frente. A Academia Flex também tem musculação, mas está fora do raio de 1 km.

### 5.4. Leitura com cache e busca, com todos os bancos no ar
```bash
docker exec nosql_redis redis-cli DEL treinna:plans:todos
curl -s http://localhost:3400/api/plans | jq -c '{origem, total}'
curl -s http://localhost:3400/api/plans | jq -c '{origem, total}'
curl -s "http://localhost:3400/api/gyms/search?q=crosfit" | jq -c '{origem, resultados: [.resultados[].nome]}'
```
*Saída Esperada:*
```
{"origem":"MONGODB (CACHE MISS)","total":3}
{"origem":"REDIS (CACHE HIT)","total":3}
{"origem":"ELASTICSEARCH (multi_match com filtros e fuzziness)","resultados":["Crossfit Guarapuava","Uplay Guarapuava"]}
```

### 5.5. Redis fora do ar: a mesma leitura
```bash
docker stop nosql_redis
curl -s -o /dev/null -w 'HTTP %{http_code} em %{time_total}s\n' http://localhost:3400/api/plans
curl -s http://localhost:3400/api/plans | jq -c '{origem, total}'
curl -s http://localhost:3400/api/gyms/ranking/top -w ' [%{http_code}]\n'
```
*Saída Esperada:* a leitura continua com HTTP 200, direto do MongoDB, em poucos milissegundos (sem esperar o Redis voltar); o ranking, que só existe no Redis, responde 503 na hora.
```
HTTP 200 em 0.004951s
{"origem":"MONGODB (REDIS FORA DO AR, SEM CACHE)","total":3}
{"erro":"Ranking indisponível no momento: o Redis está fora do ar."} [503]
```
(O tempo varia por máquina; o que importa é o HTTP 200 em milissegundos, e não em segundos.)

### 5.6. Elasticsearch fora do ar: a mesma busca
```bash
docker stop nosql_elasticsearch
curl -s "http://localhost:3400/api/gyms/search?q=crossfit" | jq -c '{origem, aviso, resultados: [.resultados[].nome]}'
curl -s "http://localhost:3400/api/gyms/search?q=crosfit" | jq -c '{origem, total}'
```
*Saída Esperada:* a busca responde em cerca de 1,5 s (o limite de espera pelo Elasticsearch), pela busca simples no MongoDB, com o aviso. Sem o Elasticsearch, o erro de digitação deixa de ser tolerado.
```
{"origem":"MONGODB ($regex, ELASTICSEARCH FORA DO AR)","aviso":"Busca simplificada: sem relevância, sem tolerância a erro de digitação e sensível a acentos.","resultados":["Uplay Guarapuava","Crossfit Guarapuava"]}
{"origem":"MONGODB ($regex, ELASTICSEARCH FORA DO AR)","total":0}
```

### 5.7. Os dois de volta
```bash
docker start nosql_redis nosql_elasticsearch
until curl -s -f http://localhost:9234 >/dev/null; do sleep 2; done; sleep 3
curl -s http://localhost:3400/api/health | jq -c '{status_geral, redis: .bancos.redis.status, elasticsearch: .bancos.elasticsearch.status}'
curl -s "http://localhost:3400/api/gyms/search?q=crosfit" | jq -c '{origem, resultados: [.resultados[].nome]}'
```
*Saída Esperada:* (o Elasticsearch leva de 10 a 30 s para voltar)
```
{"status_geral":"OK","redis":"ONLINE","elasticsearch":"ONLINE"}
{"origem":"ELASTICSEARCH (multi_match com filtros e fuzziness)","resultados":["Crossfit Guarapuava","Uplay Guarapuava"]}
```

### 5.8. Escrita crítica: check-in com `w: "majority"`
```bash
GYM_ID=$(curl -s "http://localhost:3400/api/perto/academias?lat=-25.3953&lon=-51.4628&raio_km=0.1" | jq -r '.academias[0].id')
USER_ID=$(docker exec nosql_mongo mongosh -u root -p root --quiet --eval 'db.getSiblingDB("treinna").users.findOne({email:"eduardo@email.com"})._id.toString()')

# O aluno na porta da Uplay (cerca de 25 m)
curl -s -X POST http://localhost:3400/api/checkins -H "Content-Type: application/json" \
  -d "{\"user_id\":\"$USER_ID\",\"gym_id\":\"$GYM_ID\",\"lat\":-25.3955,\"lon\":-51.4627}" -w ' [%{http_code}]\n'

# O aluno a 220 m da academia
curl -s -X POST http://localhost:3400/api/checkins -H "Content-Type: application/json" \
  -d "{\"user_id\":\"$USER_ID\",\"gym_id\":\"$GYM_ID\",\"lat\":-25.3935,\"lon\":-51.4620}" -w ' [%{http_code}]\n'

# A maioria não confirmou a tempo (simulado): o check-in foi gravado mesmo assim
curl -s -X POST "http://localhost:3400/api/checkins?simular_falha=confirmacao" -H "Content-Type: application/json" \
  -d "{\"user_id\":\"$USER_ID\",\"gym_id\":\"$GYM_ID\",\"lat\":-25.3955,\"lon\":-51.4627}" -w ' [%{http_code}]\n'

# Os dois check-ins aceitos estão no MongoDB
docker exec nosql_mongo mongosh -u root -p root --quiet --eval "db.getSiblingDB('treinna').checkins.countDocuments({ user_id: ObjectId('$USER_ID'), status: 'pendente' })"
```
*Saída Esperada:* (os valores de `checkin_id` mudam a cada execução)
```
{"gravado":true,"confirmacao":"maioria dos nós (writeConcern majority)","checkin_id":"6b0de172bcf1c9f460821d66","academia":"Uplay Guarapuava","status":"pendente"} [201]
{"erro":"Check-in recusado: você precisa estar a até 200 m da academia."} [422]
{"gravado":true,"confirmacao":"sem confirmação da maioria dos nós","checkin_id":"6b0de172bcf1c9f460821d67","aviso":"Não repita o check-in: ele já foi registrado e seria duplicado."} [202]
2
```
O 202 mostra que o `MongoWriteConcernError` não foi tratado como "não gravou": a contagem confirma os dois check-ins no banco.

### 5.9. MongoDB fora do ar: 503 com mensagem clara
```bash
docker stop nosql_mongo
curl -s -o /dev/null -w 'HTTP %{http_code}\n' "http://localhost:3400/api/perto/academias?lat=-25.3935&lon=-51.4620"
curl -s "http://localhost:3400/api/perto/academias?lat=-25.3935&lon=-51.4620" | jq -c '{erro}'
docker start nosql_mongo
sleep 5; curl -s "http://localhost:3400/api/perto/academias?lat=-25.3935&lon=-51.4620" | jq -c '{origem, total}'
```
*Saída Esperada:* cada chamada leva cerca de 5 s (o tempo de espera do driver) e responde 503 com a mensagem; com o MongoDB de volta, a API volta a responder sozinha, sem reiniciar.
```
HTTP 503
{"erro":"Academias próximas indisponíveis no momento. Tente novamente em instantes."}
{"origem":"MONGODB ($near com índice 2dsphere)","total":3}
```

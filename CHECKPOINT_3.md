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
